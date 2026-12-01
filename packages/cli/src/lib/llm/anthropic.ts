/**
 * AnthropicLlmClient — the Anthropic backend, with two transports.
 *
 * AGENT SDK (default): the gated `query()` re-exported from lib/claude-sdk.ts,
 * one-shot with `tools: []`. Byte-for-byte think's original curation call, so
 * subscription billing is unchanged and the consent gate still fires inside the
 * wrapped `query`. `schema` is ADVISORY here: the curation prompts already say
 * "respond only with a valid JSON object" and are tuned against that, so we
 * return raw text and let the caller parse it. Forcing tool_use would diverge
 * from the prompt the model was tuned on.
 *
 * MESSAGES API (when `req.strictSchema`): `@anthropic-ai/sdk` with a forced
 * `tool_use` whose `input_schema` the API enforces server-side. This is the
 * path the daemon compaction/supersession workers have always used, and it is
 * why they can treat a malformed response as a bug rather than a retry. It
 * needs an API key.
 *
 * The split is deliberate. `strictSchema` is opt-in precisely so that porting
 * an operation onto this client cannot silently change how hard its output
 * shape is enforced — the failure mode that matters is a caller that used to
 * get server-validated JSON quietly starting to get prose.
 */

import Anthropic from '@anthropic-ai/sdk';
import type { TextBlockParam, Tool } from '@anthropic-ai/sdk/resources/messages/messages.js';
import { query } from '../claude-sdk.js';
import { requireLlmConsent } from '../llm-consent.js';
import { resolveThinkApiKey } from '../api-key.js';
import {
  type LlmClient,
  type LlmRequest,
  type LlmResponse,
  LlmStructuredOutputError,
} from './client.js';

/** Default model for the Anthropic path when a request omits `model`. */
const DEFAULT_MODEL = 'claude-sonnet-4-6';

type StrictShape = 'forced' | 'auto';

/** Output tokens added to a request on a model that thinks on every call. */
export const THINKING_HEADROOM_TOKENS = 4096;

/**
 * Models known to take the original strict request: forced tool choice, a
 * `temperature`, and no thinking unless asked. Everything else, including an
 * id this build has never heard of, gets the `auto` shape, which every current
 * model accepts. Claude Opus 5.5 and Sonnet 5.5 answer a forced tool choice
 * with a 400, as do the Fable 5.1+ models; Opus 4.7 and later reject
 * `temperature`.
 */
const FORCED_SHAPE_MODELS = /^claude-(?:3|haiku-4-5|sonnet-4|opus-4)/;
/** The Opus 4 releases that are NOT in that set: 4.7 and 4.8 reject `temperature`. */
const NEWER_OPUS_4 = /^claude-opus-4-[78](?!\d)/;

/** Corrections learned from the API in this process, by model id. */
const learnedShapes = new Map<string, StrictShape>();

function strictShapeFor(model: string): StrictShape {
  const learned = learnedShapes.get(model);
  if (learned) return learned;
  return FORCED_SHAPE_MODELS.test(model) && !NEWER_OPUS_4.test(model) ? 'forced' : 'auto';
}

/**
 * A 400 that names a field only one of the two shapes sends: the model wants
 * the other shape. Forced sends a named tool_choice and sampling parameters;
 * auto sends `output_config` (effort). Both send `tool_choice`, so a
 * complaint about it counts for whichever shape was sent.
 */
function rejectsShape(err: unknown, shape: StrictShape): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { status?: unknown; message?: unknown };
  if (e.status !== 400 || typeof e.message !== 'string') return false;
  return (shape === 'forced' ? /tool_choice|temperature|top_p|top_k/ : /tool_choice|output_config|effort/).test(e.message);
}

/** Forget what was learned. Test seam only. */
export function resetLearnedStrictShapes(): void {
  learnedShapes.clear();
}

/** The slice of the Agent SDK `query` we depend on — injectable for tests. */
export type QueryFn = typeof query;

/** Minimal shape of the Messages API call we make — injectable for tests. */
export interface MessagesCreateFn {
  (body: Record<string, unknown>): Promise<{
    content: Array<Record<string, unknown>>;
    stop_reason?: string | null;
  }>;
}

export interface AnthropicLlmOptions {
  /**
   * The model the provider entry names (`cortex.llm.providers.<name>.model`).
   * When set it is the model every request through this client is sent to: a
   * request's own `model` is that operation's built-in default and applies
   * only to a provider that names none. Through 3.8.0 the provider's model
   * was never passed in, so it was accepted by config and then ignored
   * (think-cli#127).
   */
  model?: string;
  /** Defaults to the gated SDK `query`; tests inject a fake. */
  queryFn?: QueryFn;
  /** Defaults to a real `Anthropic` client bound to the resolved think key. */
  messagesCreate?: MessagesCreateFn;
}

export class AnthropicLlmClient implements LlmClient {
  readonly name = 'anthropic';
  private readonly queryFn: QueryFn;
  private readonly messagesCreateOverride?: MessagesCreateFn;
  /**
   * Built on first strict call and reused. Lazy because constructing it reads
   * the API key — an instance that never runs a strict request must not require
   * one, which is what keeps the Agent SDK path usable with no key at all.
   */
  private messagesCreateCached?: MessagesCreateFn;
  private readonly providerModel?: string;

  /**
   * Back-compat: the original constructor took `queryFn` positionally. Both
   * `new AnthropicLlmClient(fakeQuery)` and the options object work.
   */
  constructor(opts: QueryFn | AnthropicLlmOptions = {}) {
    const o: AnthropicLlmOptions = typeof opts === 'function' ? { queryFn: opts } : opts;
    this.queryFn = o.queryFn ?? query;
    this.messagesCreateOverride = o.messagesCreate;
    const model = o.model?.trim();
    this.providerModel = model !== undefined && model.length > 0 ? model : undefined;
  }

  /**
   * A model the user set for this one operation, else the provider's model,
   * else the request's (the operation's built-in default), else ours.
   */
  private modelFor(req: LlmRequest): string {
    if (req.modelPinned && req.model) return req.model;
    return this.providerModel ?? req.model ?? DEFAULT_MODEL;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    if (req.strictSchema && req.schema) return this.completeStrict(req);
    return this.completeViaAgentSdk(req);
  }

  /** Agent SDK path — unchanged legacy behaviour, schema advisory. */
  private async completeViaAgentSdk(req: LlmRequest): Promise<LlmResponse> {
    // Flatten messages into the single prompt string the Agent SDK takes. For
    // one-shot curation there is exactly one user message; if a caller ever
    // passes multiple turns we join them so nothing is silently dropped.
    const prompt = req.messages.map((m) => m.content).join('\n\n');

    let result = '';
    for await (const message of this.queryFn({
      prompt,
      options: {
        systemPrompt: req.system,
        tools: [],
        model: this.modelFor(req),
        persistSession: false,
      },
    })) {
      if ('result' in message && typeof message.result === 'string') {
        result = message.result;
      }
    }

    if (!result) {
      throw new Error('No result returned from Anthropic curation');
    }

    return { text: result };
  }

  /**
   * Messages API path — the schema becomes a forced tool the API validates.
   * Returns the tool input as `json` AND as serialized `text`, so callers that
   * parse text and callers that read `json` both work.
   */
  private async completeStrict(req: LlmRequest): Promise<LlmResponse> {
    // The Agent SDK path gets its gate inside the wrapped `query`; this path
    // bypasses that wrapper, so gate it explicitly. Without this line the
    // strict transport would be an un-gated route to Anthropic.
    requireLlmConsent();

    const schema = req.schema!;
    const tool: Tool = {
      name: schema.name,
      description: schema.description ?? `Return the ${schema.name} result.`,
      input_schema: schema.schema as Tool['input_schema'],
    };

    const systemBlock: TextBlockParam = {
      type: 'text',
      text: req.system,
      ...(req.cacheSystem ? { cache_control: { type: 'ephemeral' as const } } : {}),
    };

    const create =
      this.messagesCreateOverride ??
      (this.messagesCreateCached ??= defaultMessagesCreate());
    const model = this.modelFor(req);
    const baseMessages: Array<Record<string, unknown>> = req.messages.map((m) => ({ role: m.role, content: m.content }));

    // The request takes one of two shapes, by what the model accepts
    // (think-cli#129). `forced` is the original: tool_choice names the tool.
    // `auto` is for models that reject forced tool choice and sampling
    // parameters and think on every request: the tool is offered with
    // tool_choice auto, the system prompt says to call it, effort is low,
    // and max_tokens gets headroom because thinking spends output tokens.
    const send = (shape: StrictShape, messages: Array<Record<string, unknown>>) =>
      shape === 'forced'
        ? create({
            model,
            max_tokens: req.maxTokens,
            ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
            system: [systemBlock],
            tools: [tool],
            tool_choice: { type: 'tool', name: schema.name, disable_parallel_tool_use: true },
            messages,
          })
        : create({
            model,
            max_tokens: req.maxTokens + THINKING_HEADROOM_TOKENS,
            output_config: { effort: 'low' },
            system: [
              systemBlock,
              { type: 'text', text: `Respond only by calling the ${schema.name} tool. Do not answer in text.` },
            ],
            tools: [tool],
            tool_choice: { type: 'auto', disable_parallel_tool_use: true },
            messages,
          });

    let shape = strictShapeFor(model);
    let response;
    try {
      response = await send(shape, baseMessages);
    } catch (err) {
      // The id-based guess was wrong for this model: the API said so. Use the
      // other shape from now on in this process, and once for this request.
      // A second rejection propagates; the shapes are never tried in a loop.
      if (!rejectsShape(err, shape)) throw err;
      shape = shape === 'forced' ? 'auto' : 'forced';
      learnedShapes.set(model, shape);
      response = await send(shape, baseMessages);
    }

    const findToolUse = (r: { content: Array<Record<string, unknown>> }) =>
      r.content.find((b) => b.type === 'tool_use' && b.name === schema.name) as { input?: unknown } | undefined;

    let toolUse = findToolUse(response);
    let truncated = response.stop_reason === 'max_tokens';

    // With tool_choice auto the model may answer in text. Ask once more,
    // handing its own turn back unchanged (thinking blocks included).
    if (shape === 'auto' && !toolUse && !truncated && response.content.length > 0) {
      response = await send(shape, [
        ...baseMessages,
        { role: 'assistant', content: response.content },
        { role: 'user', content: `Call the ${schema.name} tool now with your answer. Do not reply in text.` },
      ]);
      toolUse = findToolUse(response);
      truncated = response.stop_reason === 'max_tokens';
    }

    if (!toolUse || toolUse.input === undefined) {
      throw new LlmStructuredOutputError(
        `Anthropic returned no ${schema.name} tool_use block (strictSchema was requested).` +
          (truncated ? ` The response hit max_tokens=${req.maxTokens} — raise the budget.` : ''),
        truncated,
      );
    }

    return {
      text: JSON.stringify(toolUse.input),
      json: toolUse.input,
      ...(truncated ? { truncated: true } : {}),
    };
  }
}

/** Lazily bind a real Messages client so no key is read until strict mode runs. */
function defaultMessagesCreate(): MessagesCreateFn {
  const client = new Anthropic({ apiKey: resolveThinkApiKey() });
  return (body) =>
    client.messages.create(
      body as unknown as Parameters<typeof client.messages.create>[0],
    ) as unknown as Promise<{ content: Array<Record<string, unknown>> }>;
}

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

/** Output tokens added to a request on a model that may think on every call. */
export const THINKING_HEADROOM_TOKENS = 4096;

/**
 * The optional parts of a strict request. Any model id is sent as given: this
 * build keeps NO list of models it "supports". What varies by model is which
 * optional settings it accepts, and that is learned from the API. A 400 that
 * names one of these settings turns that setting off for the model, the
 * request is sent again, and the result is remembered for the process
 * (think-cli#129). So a model released after this build needs no change here.
 */
interface StrictOptions {
  /**
   * `forced` names the tool in tool_choice. `auto` offers it and tells the
   * model to call it, with `disable_parallel_tool_use`. `plain` is auto
   * without that flag. `omit` sends no tool_choice at all.
   */
  toolChoice: 'forced' | 'auto' | 'plain' | 'omit';
  /** Send the caller's `temperature`. */
  temperature: boolean;
  /** Send `output_config: { effort: "low" }`. */
  effort: boolean;
}

/**
 * Where every model starts: the cheapest form. A forced tool call makes the
 * model answer with the tool and nothing else, with no thinking first, so it
 * is the fastest and uses the fewest output tokens (think-cli#131: on
 * claude-haiku-5-5 the other form was about 2.5 times slower and nearly three
 * times the output). A model that refuses the forced call, or the
 * temperature, says so in a 400 and is corrected below.
 *
 * No model id is looked at. A build that guessed from the id sent Haiku 5.5
 * the slow form because its name looked new.
 */
const STARTING_OPTIONS: StrictOptions = { toolChoice: 'forced', temperature: true, effort: false };

/** What the API has taught this process, by model id. */
const learnedOptions = new Map<string, StrictOptions>();

/**
 * Turn off the one optional setting a 400 names, or return null when the
 * error is not about a setting THIS request sent (the caller then rethrows).
 * Every branch checks that the setting was on in `sent`, so a result always
 * differs from `sent`: a 400 that names a setting already off returns null.
 */
function withoutRejectedSetting(err: unknown, sent: StrictOptions, callerSetTemperature: boolean): StrictOptions | null {
  if (typeof err !== 'object' || err === null) return null;
  const e = err as { status?: unknown; message?: unknown };
  if (e.status !== 400 || typeof e.message !== 'string') return null;
  const message = e.message;
  if (sent.temperature && callerSetTemperature && /temperature|top_p|top_k/.test(message)) {
    return { ...sent, temperature: false };
  }
  if (sent.effort && /output_config|effort/.test(message)) return { ...sent, effort: false };
  if (sent.toolChoice === 'auto' && /disable_parallel_tool_use/.test(message)) return { ...sent, toolChoice: 'plain' };
  if (/tool_choice/.test(message)) {
    // Without a forced call the model may think first: ask for low effort.
    if (sent.toolChoice === 'forced') return { ...sent, toolChoice: 'auto', effort: true };
    if (sent.toolChoice === 'auto') return { ...sent, toolChoice: 'plain' };
    if (sent.toolChoice === 'plain') return { ...sent, toolChoice: 'omit' };
  }
  return null;
}

/**
 * Most requests one strict call may send while correcting its settings: the
 * first, plus one for each setting that can be turned off (temperature,
 * effort, and three steps of tool_choice). The corrections end by
 * construction; this cap is what stops paid calls if that ever stops being
 * true.
 */
const MAX_STRICT_ATTEMPTS = 6;

const TOOL_CHOICE: Record<StrictOptions['toolChoice'], (name: string) => Record<string, unknown>> = {
  forced: (name) => ({ tool_choice: { type: 'tool', name, disable_parallel_tool_use: true } }),
  auto: () => ({ tool_choice: { type: 'auto', disable_parallel_tool_use: true } }),
  plain: () => ({ tool_choice: { type: 'auto' } }),
  omit: () => ({}),
};

/**
 * The request form each model is on in this process, in words, for `think
 * doctor` (through the daemon's `status`). Only models that have made a
 * strict call and had a setting corrected appear; the rest are on the
 * starting form.
 */
export function learnedRequestForms(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [model, o] of learnedOptions) {
    const call =
      o.toolChoice === 'forced' ? 'forced tool call'
        : o.toolChoice === 'omit' ? 'tool offered, no tool_choice (the model may think first)'
          : 'tool offered, not forced (the model may think first)';
    out[model] = [call, o.temperature ? null : 'no temperature', o.effort ? 'low effort' : null]
      .filter((part) => part !== null)
      .join(', ');
  }
  return out;
}

/** Forget what was learned. Test seam only. */
export function resetLearnedStrictOptions(): void {
  learnedOptions.clear();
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

    const sendsTemperature = req.temperature !== undefined;
    const send = (o: StrictOptions, messages: Array<Record<string, unknown>>) => {
      const forced = o.toolChoice === 'forced';
      return create({
        model,
        // Without a forced tool call the model may think first, and thinking
        // is billed against max_tokens: leave room for it.
        max_tokens: forced ? req.maxTokens : req.maxTokens + THINKING_HEADROOM_TOKENS,
        ...(o.temperature && sendsTemperature ? { temperature: req.temperature } : {}),
        ...(o.effort ? { output_config: { effort: 'low' } } : {}),
        system: forced
          ? [systemBlock]
          : [
              systemBlock,
              { type: 'text', text: `Respond only by calling the ${schema.name} tool. Do not answer in text.` },
            ],
        tools: [tool],
        ...TOOL_CHOICE[o.toolChoice](schema.name),
        messages,
      });
    };

    // Send; when the API refuses one optional setting, drop it and send again.
    let options = learnedOptions.get(model) ?? STARTING_OPTIONS;
    let response;
    for (let attempt = 1; ; attempt++) {
      try {
        response = await send(options, baseMessages);
        break;
      } catch (err) {
        const next = attempt < MAX_STRICT_ATTEMPTS ? withoutRejectedSetting(err, options, sendsTemperature) : null;
        if (next === null) throw err;
        options = next;
        learnedOptions.set(model, options);
      }
    }

    const findToolUse = (r: { content: Array<Record<string, unknown>> }) =>
      r.content.find((b) => b.type === 'tool_use' && b.name === schema.name) as { input?: unknown } | undefined;

    let toolUse = findToolUse(response);
    let truncated = response.stop_reason === 'max_tokens';

    // With tool_choice auto the model may answer in text. Ask once more,
    // handing its own turn back unchanged (thinking blocks included).
    if (options.toolChoice !== 'forced' && !toolUse && !truncated && response.content.length > 0) {
      response = await send(options, [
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

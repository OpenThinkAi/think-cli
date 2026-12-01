/**
 * An `anthropic` provider's `model` is the model that gets called
 * (think-cli#127).
 *
 * Through 3.8.0 the router built the Anthropic client without the provider's
 * model, so each operation's own hardcoded id was sent whatever the provider
 * said: routing compaction to a provider named `sonnet` with
 * `model: "claude-sonnet-5-5"` still called `claude-haiku-4-5`, with no error.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AnthropicLlmClient,
  THINKING_HEADROOM_TOKENS,
  learnedRequestForms,
  resetLearnedStrictOptions,
} from '../../src/lib/llm/anthropic.js';
import { LlmStructuredOutputError, type LlmRequest } from '../../src/lib/llm/client.js';
import {
  OPERATION_DEFAULT_MODELS,
  OP_COMPACTION,
  OP_SUMMARY,
  OP_SUPERSESSION,
  describeOperationTarget,
} from '../../src/lib/llm/router.js';
import type { LlmConfig } from '../../src/lib/config.js';

vi.mock('../../src/lib/llm-consent.js', () => ({
  requireLlmConsent: vi.fn(),
  hasLlmConsent: vi.fn(() => true),
  LlmConsentError: class LlmConsentError extends Error {},
}));

const SCHEMA = {
  name: 'submit_thing',
  description: 'Submit the thing.',
  schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
};

/** A request the way compaction sends it: strict schema, the operation's own model. */
const strictReq = (model?: string): LlmRequest => ({
  system: 'sys',
  messages: [{ role: 'user', content: 'go' }],
  maxTokens: 500,
  schema: SCHEMA,
  strictSchema: true,
  ...(model ? { model } : {}),
});

const toolUse = () => ({ content: [{ type: 'tool_use', name: 'submit_thing', input: { value: 'ok' } }], stop_reason: 'tool_use' });

/** A fake Agent SDK `query` that records the options it was called with. */
function fakeQuery() {
  const calls: Array<Record<string, unknown>> = [];
  const fn = ((args: { options?: Record<string, unknown> }) => {
    calls.push(args.options ?? {});
    return (async function* () {
      yield { result: 'done' };
    })();
  }) as unknown as ConstructorParameters<typeof AnthropicLlmClient>[0];
  return { fn, calls };
}

describe('AnthropicLlmClient: which model is sent', () => {
  it('sends the provider\'s model on the strict (Messages API) path, over the request\'s', async () => {
    const create = vi.fn(async () => toolUse());
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-sonnet-5-5' });

    await client.complete(strictReq(OPERATION_DEFAULT_MODELS[OP_COMPACTION]));

    expect((create.mock.calls[0][0] as { model: string }).model).toBe('claude-sonnet-5-5');
  });

  it('sends the provider\'s model on the Agent SDK path, over the request\'s', async () => {
    const { fn, calls } = fakeQuery();
    const client = new AnthropicLlmClient({ queryFn: fn as never, model: 'claude-sonnet-5-5' });

    await client.complete({
      system: 'sys',
      messages: [{ role: 'user', content: 'go' }],
      maxTokens: 500,
      model: OPERATION_DEFAULT_MODELS[OP_SUMMARY],
    });

    expect(calls[0].model).toBe('claude-sonnet-5-5');
  });

  it('a model pinned for one operation wins over the provider\'s', async () => {
    const { fn, calls } = fakeQuery();
    const client = new AnthropicLlmClient({ queryFn: fn as never, model: 'claude-sonnet-5-5' });

    // What the dashboard digest sends when `dashboard.digest.model` is set.
    await client.complete({
      system: 'sys',
      messages: [{ role: 'user', content: 'go' }],
      maxTokens: 500,
      model: 'claude-haiku-4-5',
      modelPinned: true,
    });

    expect(calls[0].model).toBe('claude-haiku-4-5');
  });

  it('with no provider model, sends the request\'s: the operation\'s built-in default', async () => {
    const create = vi.fn(async () => toolUse());
    for (const model of [undefined, '', '   ']) {
      const client = new AnthropicLlmClient({ messagesCreate: create, model });
      await client.complete(strictReq('claude-haiku-4-5'));
    }
    expect(create.mock.calls.map((c) => (c[0] as { model: string }).model)).toEqual([
      'claude-haiku-4-5', 'claude-haiku-4-5', 'claude-haiku-4-5',
    ]);
  });
});

describe('describeOperationTarget', () => {
  // The config from the issue.
  const llm: LlmConfig = {
    providers: {
      claude: { kind: 'anthropic' },
      sonnet: { kind: 'anthropic', model: 'claude-sonnet-5-5' },
    },
    operations: { compaction: 'sonnet', supersession: 'sonnet' },
    default: 'claude',
    fallback: 'claude',
  };

  it('reports the provider\'s model for an operation routed to a provider that names one', () => {
    for (const op of [OP_COMPACTION, OP_SUPERSESSION] as const) {
      expect(describeOperationTarget(op, llm)).toEqual({
        operation: op, provider: 'sonnet', kind: 'anthropic', model: 'claude-sonnet-5-5', modelSource: 'provider',
      });
    }
  });

  it('reports the built-in model for a provider that names none', () => {
    expect(describeOperationTarget(OP_SUMMARY, llm)).toEqual({
      operation: OP_SUMMARY, provider: 'claude', kind: 'anthropic', model: 'claude-haiku-4-5', modelSource: 'built-in',
    });
  });

  it('reports the built-in model on plain anthropic when no registry is configured', () => {
    expect(describeOperationTarget(OP_COMPACTION, undefined)).toEqual({
      operation: OP_COMPACTION, provider: 'anthropic', kind: 'anthropic', model: 'claude-haiku-4-5', modelSource: 'built-in',
    });
  });

  it('reports an openai provider\'s own model, and nothing selected when nothing is', () => {
    const local: LlmConfig = {
      providers: {
        studio: { kind: 'openai', endpoint: 'http://127.0.0.1:8000/v1', model: 'qwen3' },
        claude: { kind: 'anthropic' },
      },
      // Two providers and no default: an operation that is not mapped selects none.
      operations: { compaction: 'studio' },
    };
    expect(describeOperationTarget(OP_COMPACTION, local)).toMatchObject({
      provider: 'studio', kind: 'openai', model: 'qwen3', modelSource: 'provider',
    });
    expect(describeOperationTarget(OP_SUMMARY, local)).toMatchObject({ provider: null, kind: null });
  });
});

// ---------------------------------------------------------------------------
// think-cli#129, #131: the request adapts to what the model accepts
// ---------------------------------------------------------------------------

describe('strict requests adapt to the model (think-cli#129, #131)', () => {
  beforeEach(() => resetLearnedStrictOptions());

  type Body = Record<string, any>;
  type Reply = { content: Array<Record<string, unknown>>; stop_reason: string };
  const text = (t: string): Reply => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' });
  const thinkingThenTool = (): Reply => ({
    content: [
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'tool_use', name: 'submit_thing', input: { value: 'ok' } },
    ],
    stop_reason: 'tool_use',
  });
  const refuse = (message: string) => Object.assign(new Error(`400 invalid_request_error: ${message}`), { status: 400 });

  /**
   * A stand-in for the Messages API serving one model, described by what that
   * model accepts. The model's NAME plays no part, which is the point.
   */
  function api(accepts: { forced: boolean; temperature: boolean; effort?: boolean }, reply: () => Reply = thinkingThenTool) {
    return vi.fn(async (body: Body): Promise<Reply> => {
      if ('temperature' in body && !accepts.temperature) throw refuse('temperature: not supported for this model');
      if (body.tool_choice?.type === 'tool' && !accepts.forced) {
        throw refuse('tool_choice: type "tool" and "any" are not supported for this model.');
      }
      if ('output_config' in body && accepts.effort === false) throw refuse('output_config: Extra inputs are not permitted');
      return body.tool_choice?.type === 'tool' ? toolUse() : reply();
    });
  }
  const req = () => ({ ...strictReq(), temperature: 0.2 });
  const forms = (create: ReturnType<typeof api>) =>
    create.mock.calls.map((c) => [c[0].tool_choice?.type ?? 'none', 'temperature' in c[0], 'output_config' in c[0]]);

  it('a model that accepts everything gets the original request, in one call', async () => {
    const create = api({ forced: true, temperature: true });
    await new AnthropicLlmClient({ messagesCreate: create, model: 'claude-haiku-4-5' }).complete(req());

    expect(create).toHaveBeenCalledTimes(1);
    const body = create.mock.calls[0][0];
    expect(body.tool_choice).toMatchObject({ type: 'tool', name: 'submit_thing' });
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(500);
    expect(body.output_config).toBeUndefined();
    expect(body.system).toHaveLength(1);
  });

  it('a model that only refuses temperature keeps the forced call: no thinking form (#131, claude-haiku-5-5)', async () => {
    const create = api({ forced: true, temperature: false });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-haiku-5-5' });

    expect((await client.complete(req())).json).toEqual({ value: 'ok' });
    await client.complete(req());

    // One rejected call teaches it; after that every request is the fast form.
    expect(forms(create)).toEqual([['tool', true, false], ['tool', false, false], ['tool', false, false]]);
    const last = create.mock.calls.at(-1)![0];
    expect(last.max_tokens).toBe(500);
    expect(last.system).toHaveLength(1);
    expect(learnedRequestForms()).toEqual({ 'claude-haiku-5-5': 'forced tool call, no temperature' });
  });

  it('a model that refuses the forced call gets the tool offered, low effort and room to think (#129, claude-sonnet-5-5)', async () => {
    const create = api({ forced: false, temperature: false });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-sonnet-5-5' });

    expect((await client.complete(req())).json).toEqual({ value: 'ok' });
    await client.complete(req());

    const last = create.mock.calls.at(-1)![0];
    expect(last.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect('temperature' in last).toBe(false);
    expect(last.output_config).toEqual({ effort: 'low' });
    expect(last.max_tokens).toBe(500 + THINKING_HEADROOM_TOKENS);
    expect(last.system.at(-1).text).toContain('Respond only by calling the submit_thing tool');
    // Two settings learned on the first request, then one call per request.
    expect(create).toHaveBeenCalledTimes(4);
    expect(learnedRequestForms()['claude-sonnet-5-5']).toBe(
      'tool offered, not forced (the model may think first), no temperature, low effort',
    );
  });

  it.each(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-4-20250514', 'claude-nova-9', 'anthropic.some-model-v1'])(
    'the model id plays no part: %s starts from the same forced request',
    async (model) => {
      const create = api({ forced: true, temperature: true });
      await new AnthropicLlmClient({ messagesCreate: create, model }).complete(req());
      expect(forms(create)).toEqual([['tool', true, false]]);
      expect(create.mock.calls[0][0].model).toBe(model);
    },
  );

  it('asks once more when a model answers in text, handing its turn back unchanged', async () => {
    const first = text('Here is my answer: ok');
    let replies = 0;
    const create = api({ forced: false, temperature: false }, () => (replies++ === 0 ? first : thinkingThenTool()));
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-sonnet-5-5' });

    const res = await client.complete(req());

    const second = create.mock.calls.at(-1)![0];
    expect(second.messages.at(-2)).toEqual({ role: 'assistant', content: first.content });
    expect(second.messages.at(-1).content).toContain('Call the submit_thing tool now');
    expect(res.json).toEqual({ value: 'ok' });
  });

  it('gives up after one re-ask with the structured-output error the workers already handle', async () => {
    const create = api({ forced: false, temperature: false }, () => text('still prose'));
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-sonnet-5-5' });

    await expect(client.complete(req())).rejects.toBeInstanceOf(LlmStructuredOutputError);
    // forced+temperature, forced, then the offered form twice (ask, re-ask).
    expect(create).toHaveBeenCalledTimes(4);
  });

  it('a model that refuses effort keeps everything else: only that setting is dropped', async () => {
    const create = api({ forced: false, temperature: true, effort: false });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'anthropic.claude-opus-4-1-v1' });

    expect((await client.complete(req())).json).toEqual({ value: 'ok' });
    expect(forms(create)).toEqual([['tool', true, false], ['auto', true, true], ['auto', true, false]]);
  });

  it('any model works: one that refuses every optional setting still gets its call', async () => {
    // Stricter than any model known today: no sampling parameters, no effort,
    // no tool_choice in any form.
    const create = vi.fn(async (body: Body): Promise<Reply> => {
      if ('temperature' in body) throw refuse('temperature: not supported for this model');
      if ('output_config' in body) throw refuse('output_config: not supported for this model');
      if ('tool_choice' in body) throw refuse('tool_choice: not supported for this model');
      return thinkingThenTool();
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-nova-9' });

    expect((await client.complete(req())).json).toEqual({ value: 'ok' });
    const last = create.mock.calls.at(-1)![0];
    expect(last.model).toBe('claude-nova-9');
    expect('tool_choice' in last || 'output_config' in last || 'temperature' in last).toBe(false);
    // The tool and the instruction to call it are still there.
    expect(last.tools).toHaveLength(1);
    expect(last.system.at(-1).text).toContain('Respond only by calling the submit_thing tool');

    // What was learned is reused: the next request is one call.
    const before = create.mock.calls.length;
    await client.complete(req());
    expect(create.mock.calls.length).toBe(before + 1);
  });

  it('a 400 that names a setting already turned off is not retried: no loop of paid calls', async () => {
    // Refuses temperature, then keeps answering 400s that mention sampling
    // parameters although none is being sent any more.
    const create = vi.fn(async (body: Body): Promise<never> => {
      throw refuse('temperature' in body ? 'temperature is not supported' : 'only top_p may be set when thinking is enabled');
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-haiku-4-5' });

    await expect(client.complete(req())).rejects.toThrow('top_p');
    // With temperature, then without. Not a third time.
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('an error that names no setting this request sent is not retried', async () => {
    const create = vi.fn(async (_body: Body): Promise<never> => {
      throw refuse('messages: at least one message is required');
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-sonnet-5-5' });
    await expect(client.complete(req())).rejects.toThrow('messages');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('corrections end: a model that refuses tool_choice in every form gets four calls, then the error', async () => {
    const create = vi.fn(async (body: Body): Promise<never> => {
      throw refuse('tool_choice' in body ? 'tool_choice: not supported' : 'tools: not supported');
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-haiku-4-5' });
    await expect(client.complete(strictReq())).rejects.toThrow('tools: not supported');
    // forced, offered, offered without the parallel flag, no tool_choice.
    expect(create).toHaveBeenCalledTimes(4);
  });

  it('whatever the API answers, one call sends a bounded number of requests', async () => {
    // Names every setting in every error, so every correction applies in turn.
    const create = vi.fn(async (_body: Body): Promise<never> => {
      throw refuse('temperature output_config effort tool_choice disable_parallel_tool_use');
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-haiku-4-5' });
    await expect(client.complete(req())).rejects.toThrow('400');
    expect(create.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('does not swallow any other error', async () => {
    const create = vi.fn(async (_body: Body): Promise<never> => {
      throw Object.assign(new Error('401 invalid x-api-key'), { status: 401 });
    });
    const client = new AnthropicLlmClient({ messagesCreate: create });
    await expect(client.complete(strictReq('claude-haiku-4-5'))).rejects.toThrow('401');
    expect(create).toHaveBeenCalledTimes(1);
  });
});

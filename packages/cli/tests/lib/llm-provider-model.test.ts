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
// think-cli#129: models that reject forced tool choice
// ---------------------------------------------------------------------------

describe('strict requests by model (think-cli#129)', () => {
  beforeEach(() => resetLearnedStrictOptions());

  type Body = Record<string, any>;
  const text = (t: string) => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' });
  const thinkingThenTool = () => ({
    content: [
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'tool_use', name: 'submit_thing', input: { value: 'ok' } },
    ],
    stop_reason: 'tool_use',
  });
  const forcedRejected = () =>
    Object.assign(
      new Error('400 invalid_request_error: tool_choice: type "tool" and "any" are not supported for this model.'),
      { status: 400 },
    );

  it('keeps the original request on a model that takes forced tool choice', async () => {
    const create = vi.fn(async (_body: Body) => toolUse());
    const client = new AnthropicLlmClient({ messagesCreate: create });

    await client.complete({ ...strictReq('claude-haiku-4-5'), temperature: 0.2 });

    const body = create.mock.calls[0][0];
    expect(body.tool_choice).toMatchObject({ type: 'tool', name: 'submit_thing' });
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(500);
    expect(body.output_config).toBeUndefined();
    expect(body.system).toHaveLength(1);
  });

  it.each(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-4-8', 'claude-some-future-model'])(
    '%s: tool_choice auto, no temperature, low effort, headroom for thinking, an instruction to call the tool',
    async (model) => {
      const create = vi.fn(async (_body: Body) => thinkingThenTool());
      const client = new AnthropicLlmClient({ messagesCreate: create, model });

      const res = await client.complete({ ...strictReq('claude-haiku-4-5'), temperature: 0.2 });

      expect(create).toHaveBeenCalledTimes(1);
      const body = create.mock.calls[0][0];
      expect(body.model).toBe(model);
      expect(body.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
      expect('temperature' in body).toBe(false);
      expect(body.output_config).toEqual({ effort: 'low' });
      expect(body.max_tokens).toBe(500 + THINKING_HEADROOM_TOKENS);
      expect(body.system.at(-1).text).toContain('Respond only by calling the submit_thing tool');
      // The tool_use block is found behind the thinking block.
      expect(res.json).toEqual({ value: 'ok' });
    },
  );

  it('asks once more when the model answers in text, handing its turn back unchanged', async () => {
    const first = text('Here is my answer: ok');
    const create = vi
      .fn(async (_body: Body): Promise<{ content: Array<Record<string, unknown>>; stop_reason: string }> => thinkingThenTool())
      .mockImplementationOnce(async () => first);
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-sonnet-5-5' });

    const res = await client.complete(strictReq());

    expect(create).toHaveBeenCalledTimes(2);
    const second = create.mock.calls[1][0];
    expect(second.messages.at(-2)).toEqual({ role: 'assistant', content: first.content });
    expect(second.messages.at(-1).content).toContain('Call the submit_thing tool now');
    expect(res.json).toEqual({ value: 'ok' });
  });

  it('gives up after one re-ask with the structured-output error the workers already handle', async () => {
    const create = vi.fn(async (_body: Body) => text('still prose'));
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-sonnet-5-5' });

    await expect(client.complete(strictReq())).rejects.toBeInstanceOf(LlmStructuredOutputError);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('learns from the API when a model it took for an older one rejects forced tool choice', async () => {
    const create = vi.fn(async (body: Body) => {
      if (body.tool_choice.type === 'tool') throw forcedRejected();
      return thinkingThenTool();
    });
    // An id the table takes for a forced-choice model.
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-sonnet-4-9' });

    expect((await client.complete(strictReq())).json).toEqual({ value: 'ok' });
    expect(create.mock.calls.map((c) => c[0].tool_choice.type)).toEqual(['tool', 'auto']);

    // The next request goes straight to the shape that worked.
    await client.complete(strictReq());
    expect(create.mock.calls.map((c) => c[0].tool_choice.type)).toEqual(['tool', 'auto', 'auto']);
  });

  it.each([
    'claude-haiku-4-5',
    'claude-sonnet-4-6',
    'claude-opus-4-6',
    'claude-opus-4-20250514',
    'claude-opus-4-1-20250805',
    'claude-sonnet-4-5-20250929',
    'claude-3-5-haiku-20241022',
  ])('%s keeps the forced request', async (model) => {
    const create = vi.fn(async (_body: Body) => toolUse());
    await new AnthropicLlmClient({ messagesCreate: create, model }).complete(strictReq());
    expect(create.mock.calls[0][0].tool_choice.type).toBe('tool');
    expect(create.mock.calls[0][0].output_config).toBeUndefined();
  });

  it('a model that rejects effort keeps everything else: only that setting is dropped', async () => {
    const create = vi.fn(async (body: Body) => {
      if (body.output_config) {
        throw Object.assign(new Error('400 invalid_request_error: output_config: Extra inputs are not permitted'), { status: 400 });
      }
      return toolUse();
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'anthropic.claude-opus-4-1-v1' });

    expect((await client.complete(strictReq())).json).toEqual({ value: 'ok' });
    await client.complete(strictReq());
    const sent = create.mock.calls.map((c) => [c[0].tool_choice.type, 'output_config' in c[0]]);
    expect(sent).toEqual([['auto', true], ['auto', false], ['auto', false]]);
  });

  it('any model id works: a model that refuses every optional setting still gets its call', async () => {
    // A model released after this build, stricter than any known today: no
    // sampling parameters, no effort, no tool_choice in any form.
    const create = vi.fn(async (body: Body) => {
      const refuse = (field: string) =>
        Object.assign(new Error(`400 invalid_request_error: ${field}: not supported for this model`), { status: 400 });
      if ('temperature' in body) throw refuse('temperature');
      if ('output_config' in body) throw refuse('output_config');
      if ('tool_choice' in body) throw refuse('tool_choice');
      return thinkingThenTool();
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-nova-9' });

    const res = await client.complete({ ...strictReq(), temperature: 0.2 });
    expect(res.json).toEqual({ value: 'ok' });
    const last = create.mock.calls.at(-1)![0];
    expect(last.model).toBe('claude-nova-9');
    expect('tool_choice' in last || 'output_config' in last || 'temperature' in last).toBe(false);
    // The tool and the instruction to call it are still there.
    expect(last.tools).toHaveLength(1);
    expect(last.system.at(-1).text).toContain('Respond only by calling the submit_thing tool');

    // What was learned is reused: the next request is one call.
    const before = create.mock.calls.length;
    await client.complete({ ...strictReq(), temperature: 0.2 });
    expect(create.mock.calls.length).toBe(before + 1);
  });

  it('an older model that starts rejecting temperature keeps its forced tool call', async () => {
    const create = vi.fn(async (body: Body) => {
      if ('temperature' in body) {
        throw Object.assign(new Error('400 invalid_request_error: temperature is not supported'), { status: 400 });
      }
      return toolUse();
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-haiku-4-5' });

    await client.complete({ ...strictReq(), temperature: 0.2 });
    const last = create.mock.calls.at(-1)![0];
    expect(last.tool_choice.type).toBe('tool');
    expect('temperature' in last).toBe(false);
    expect(last.max_tokens).toBe(500);
  });

  it('a 400 that names a setting already turned off is not retried: no loop of paid calls', async () => {
    // Rejects temperature, then keeps answering 400s that mention sampling
    // parameters although none is being sent any more.
    const create = vi.fn(async (body: Body): Promise<never> => {
      const message = 'temperature' in body
        ? '400 invalid_request_error: temperature is not supported'
        : '400 invalid_request_error: only top_p may be set when thinking is enabled';
      throw Object.assign(new Error(message), { status: 400 });
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-haiku-4-5' });

    await expect(client.complete({ ...strictReq(), temperature: 0.2 })).rejects.toThrow('top_p');
    // With temperature, then without. Not a third time.
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('a request that sent no temperature is never retried for a temperature complaint', async () => {
    const create = vi.fn(async (_body: Body): Promise<never> => {
      throw Object.assign(new Error('400 invalid_request_error: temperature must be 1 with thinking'), { status: 400 });
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-sonnet-5-5' });
    await expect(client.complete({ ...strictReq(), temperature: 0.2 })).rejects.toThrow('temperature');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('whatever the API answers, one call sends a bounded number of requests', async () => {
    // Names every setting in every error, so every correction applies in turn.
    const create = vi.fn(async (_body: Body): Promise<never> => {
      throw Object.assign(
        new Error('400 invalid_request_error: temperature output_config effort tool_choice disable_parallel_tool_use'),
        { status: 400 },
      );
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-haiku-4-5' });
    await expect(client.complete({ ...strictReq(), temperature: 0.2 })).rejects.toThrow('400');
    expect(create.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('an error that names no setting this request sent is not retried', async () => {
    const create = vi.fn(async (_body: Body): Promise<never> => {
      throw Object.assign(new Error('400 invalid_request_error: messages: at least one message is required'), { status: 400 });
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-sonnet-5-5' });
    await expect(client.complete(strictReq())).rejects.toThrow('messages');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('corrections end: a model that refuses tool_choice in every form gets four calls, then the error', async () => {
    const create = vi.fn(async (body: Body) => {
      if ('tool_choice' in body) {
        throw Object.assign(new Error('400 invalid_request_error: tool_choice: not supported'), { status: 400 });
      }
      throw Object.assign(new Error('400 invalid_request_error: tools: not supported'), { status: 400 });
    });
    const client = new AnthropicLlmClient({ messagesCreate: create, model: 'claude-haiku-4-5' });
    await expect(client.complete(strictReq())).rejects.toThrow('tools: not supported');
    // forced, auto, plain, omitted.
    expect(create).toHaveBeenCalledTimes(4);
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

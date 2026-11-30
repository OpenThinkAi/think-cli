/**
 * An `anthropic` provider's `model` is the model that gets called
 * (think-cli#127).
 *
 * Through 3.8.0 the router built the Anthropic client without the provider's
 * model, so each operation's own hardcoded id was sent whatever the provider
 * said: routing compaction to a provider named `sonnet` with
 * `model: "claude-sonnet-5-5"` still called `claude-haiku-4-5`, with no error.
 */

import { describe, it, expect, vi } from 'vitest';
import { AnthropicLlmClient } from '../../src/lib/llm/anthropic.js';
import type { LlmRequest } from '../../src/lib/llm/client.js';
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

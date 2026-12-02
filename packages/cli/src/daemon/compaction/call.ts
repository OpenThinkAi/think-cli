/**
 * Compaction SDK call — AGT-298
 *
 * Wraps the Anthropic SDK `messages.create` call for the compaction worker.
 * Uses a cached system prompt (cache_control: ephemeral) and a forced tool_use
 * call so the API enforces the JSON output shape server-side. Retries once on
 * any invalid response.
 *
 * Network errors (5xx, rate limit) are NOT caught here — they bubble up to
 * the queue layer (AGT-299) for retry with backoff.
 */

import type { Tool } from '@anthropic-ai/sdk/resources/messages/messages.js';
import {
  LlmStructuredOutputError,
  estimateTokens,
  type LlmClient,
  type LlmJsonSchema,
} from '../../lib/llm/client.js';
import { getDefaultLlmClient, OPERATION_DEFAULT_MODELS, OP_COMPACTION } from '../../lib/llm/router.js';
import {
  COMPACTION_SYSTEM_PROMPT,
  buildCompactionMessages,
} from './prompt.js';
import type { NewEntry, CandidateEntry } from './prompt.js';
import { getConfig } from '../../lib/config.js';
import type { GlossaryEntry } from '../../lib/curation-glossary.js';
import { getCompactionGlossaryEntries } from './glossary.js';
import { daemonLog } from '../log.js';


// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type { NewEntry, CandidateEntry };

/**
 * Successful compaction result. All three fields are validated before this
 * type is returned — invalid shapes from the model go through one retry and
 * then become `CompactionResponseInvalid`.
 */
export interface CompactionSuccess {
  status: 'ok';
  compacted_text: string;
  supersedes: string[];
  topics: string[];
}

/**
 * Returned when the model response is unusable after one retry. Covers three
 * distinct failure modes: no tool_use block, schema validation failure
 * (e.g. empty compacted_text), or empty topics array. The queue (AGT-299)
 * marks the entry as compaction-skipped (AGT-304) on receiving this.
 */
export interface CompactionResponseInvalid {
  status: 'response_invalid';
}

export type CompactionResult = CompactionSuccess | CompactionResponseInvalid;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Compaction model. Haiku 4.5 — alpha.11 tried Haiku with freeform JSON and
// hit 100% validateShape failures (reverted in alpha.13). This iteration uses
// forced tool_use with a server-validated input_schema so structural conformance
// is no longer the model's job. validateShape() remains as a belt-and-braces
// check for business rules (non-empty compacted_text, non-empty topics).
const MODEL = OPERATION_DEFAULT_MODELS[OP_COMPACTION];
/** The most output tokens one compaction call may produce. */
export const COMPACTION_MAX_OUTPUT_TOKENS = 600;
const TEMPERATURE = 0.2;

const COMPACTION_TOOL: Tool = {
  name: 'submit_compaction',
  description:
    'Submit the compacted entry, list of superseded entry ids, and topic tags.',
  input_schema: {
    type: 'object',
    properties: {
      compacted_text: {
        type: 'string',
        description: 'One-line self-contained rewrite of the new entry.',
      },
      supersedes: {
        type: 'array',
        items: { type: 'string' },
        description: 'IDs of context entries that the new entry replaces.',
      },
      topics: {
        type: 'array',
        items: { type: 'string' },
        description: '1–4 short lowercase topic tags.',
      },
    },
    required: ['compacted_text', 'supersedes', 'topics'],
  },
};

/**
 * Transport-neutral view of COMPACTION_TOOL: same name, description and JSON
 * Schema, in the provider-agnostic shape `LlmClient` takes. Read directly off
 * the Tool rather than retyped, so the Anthropic tool and the OpenAI
 * `response_format` schema cannot drift apart.
 */
const COMPACTION_SCHEMA: LlmJsonSchema = {
  name: COMPACTION_TOOL.name,
  description: COMPACTION_TOOL.description,
  schema: COMPACTION_TOOL.input_schema as unknown as Record<string, unknown>,
};

// ---------------------------------------------------------------------------
// Response shape validation
// ---------------------------------------------------------------------------

/**
 * Validate business rules on tool_use.input. The API has already enforced the
 * structural shape via input_schema; this only catches semantic problems an
 * input_schema can't express (empty compacted_text → data loss if caller
 * deletes superseded entries).
 *
 * Returns the typed result or null on failure.
 */
function validateShape(parsed: unknown): CompactionSuccess | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;

  const obj = parsed as Record<string, unknown>;

  if (typeof obj.compacted_text !== 'string' || obj.compacted_text.trim() === '') return null;
  if (!Array.isArray(obj.supersedes)) return null;
  if (!obj.supersedes.every((s) => typeof s === 'string')) return null;
  if (!Array.isArray(obj.topics)) return null;
  if (!obj.topics.every((t) => typeof t === 'string')) return null;

  return {
    status: 'ok',
    compacted_text: obj.compacted_text,
    supersedes: obj.supersedes as string[],
    topics: obj.topics as string[],
  };
}

// ---------------------------------------------------------------------------
// Single attempt
// ---------------------------------------------------------------------------

async function attemptCompaction(
  client: LlmClient,
  newEntry: NewEntry,
  candidates: CandidateEntry[],
  glossary: readonly GlossaryEntry[],
): Promise<CompactionSuccess | null> {
  const { messages } = buildCompactionMessages(newEntry, candidates, glossary);

  // strictSchema: this worker treats a malformed response as a bug, not a
  // retry-and-hope — an earlier freeform-JSON iteration failed 100% of shape
  // validations. On Anthropic that means forced tool_use with a server-side
  // input_schema; on an OpenAI-compatible server, response_format json_schema.
  // cacheSystem preserves the ephemeral prompt cache this worker relies on:
  // the system prompt is fixed and re-sent once per entry.
  let response;
  try {
    response = await client.complete({
      system: COMPACTION_SYSTEM_PROMPT,
      messages: messages.map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      })),
      maxTokens: COMPACTION_MAX_OUTPUT_TOKENS,
      temperature: TEMPERATURE,
      schema: COMPACTION_SCHEMA,
      strictSchema: true,
      cacheSystem: true,
      model: MODEL,
    });
  } catch (e) {
    // A shape failure is transient model non-determinism — return null so the
    // caller's retry-once path runs. Everything else (5xx, rate limit, consent)
    // propagates untouched, which the tests pin.
    if (e instanceof LlmStructuredOutputError) return null;
    throw e;
  }

  const payload = response.json ?? safeParse(response.text);
  if (payload === undefined) return null;

  return validateShape(payload);
}

/**
 * Estimate the input tokens one compaction call would send, without sending
 * it: the same system prompt, messages and schema `attemptCompaction` builds,
 * through the client layer's own estimator (which rounds up on purpose).
 * Used by `think compaction backfill --dry-run`.
 */
export function estimateCompactionInputTokens(newEntry: NewEntry, candidates: CandidateEntry[]): number {
  const { messages } = buildCompactionMessages(newEntry, candidates);
  return estimateTokens({
    system: COMPACTION_SYSTEM_PROMPT,
    messages: messages.map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
    })),
    maxTokens: COMPACTION_MAX_OUTPUT_TOKENS,
    schema: COMPACTION_SCHEMA,
  });
}

/** Parse a text response for backends that don't return structured `json`. */
function safeParse(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Operator glossary for compaction (think-cli#122): `compaction.glossaryPath`,
 * else `THINK_CURATION_GLOSSARY`. Never throws — a missing or unreadable file
 * is logged once and compaction runs without it, since the daemon is
 * unattended. Re-read when the file's mtime or size changes.
 */
function resolveCompactionGlossary(): readonly GlossaryEntry[] {
  let configPath: string | undefined;
  try {
    configPath = getConfig().compaction?.glossaryPath;
  } catch {
    configPath = undefined;
  }
  return getCompactionGlossaryEntries(configPath, (msg) => daemonLog('compaction', msg));
}

/**
 * Run the compaction call against the Anthropic API.
 *
 * - Enforces LLM consent gate before any network call.
 * - On any invalid response (no tool_use block or business-rule failure):
 *   retries once with the identical prompt.
 * - On second failure: returns `{ status: "response_invalid" }`.
 * - Network errors (5xx, rate limit) bubble up to the caller unchanged.
 *
 * @param newEntry   The new memory entry to compact.
 * @param candidates Top-K similar candidate entries from the vector store.
 */
export async function runCompaction(
  newEntry: NewEntry,
  candidates: CandidateEntry[],
): Promise<CompactionResult> {
  const client = getDefaultLlmClient(OP_COMPACTION);
  const glossary = resolveCompactionGlossary();

  const first = await attemptCompaction(client, newEntry, candidates, glossary);
  if (first !== null) return first;

  const second = await attemptCompaction(client, newEntry, candidates, glossary);
  if (second !== null) return second;

  return { status: 'response_invalid' };
}

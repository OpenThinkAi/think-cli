/**
 * Classify a compaction failure (think-cli#120).
 *
 * The queue used to treat every error but two the same way: retry four times
 * over about 90 seconds, then mark the entry `permanently_skipped`. That is
 * wrong for a provider outage. A refused connection says nothing about the
 * entry, so spending the entry's retry budget on it strands every entry
 * written while the provider is down.
 *
 * Four kinds, each with its own handling in the queue:
 *
 *   outage     the provider could not be reached or answered with a
 *              server-side failure (connection refused, DNS, 5xx, 429,
 *              Anthropic "overloaded"). The entry waits (`deferred`) and is
 *              retried when the provider answers again. No retry budget spent.
 *   config     the call was never made because of this machine's settings:
 *              LLM consent not granted, no provider selected, a provider
 *              missing its endpoint or model. The entry stays pending; fixing
 *              the setting and restarting the daemon picks it up.
 *   content    the provider answered but the entry cannot be compacted: an
 *              unusable response twice in a row, or a task too large for the
 *              only provider allowed. Retrying the same input will not help,
 *              so the entry is `permanently_skipped` (reason `content-fault`).
 *   transient  anything else, including a request timeout against a server
 *              that is reachable. Retried with backoff; `permanently_skipped`
 *              (reason `retries-exhausted`) when the budget runs out.
 */

import { LlmConsentError } from '../../lib/llm-consent.js';
import {
  LlmContextOverflowError,
  LlmSkippedError,
  LlmUnavailableError,
} from '../../lib/llm/client.js';

export type CompactionFailureKind = 'outage' | 'config' | 'content' | 'transient';

/**
 * Thrown by the compaction pipeline to signal a content-level permanent
 * failure (e.g. `response_invalid`). Mapped straight to `permanently_skipped`
 * without consuming retry budget.
 */
export class PermanentCompactionFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentCompactionFailure';
  }
}

/** Node error codes that mean "the network path to the provider is down". */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/** A 400 that is about the size of this one request, not the shape of every request. */
const TOO_LARGE_400 = /prompt is too long|too many (?:input )?tokens|context (?:window|length)|exceeds? the (?:maximum|context)/i;

export function classifyCompactionError(err: unknown): CompactionFailureKind {
  if (err instanceof PermanentCompactionFailure) return 'content';
  if (err instanceof LlmConsentError) return 'config';
  if (err instanceof LlmUnavailableError) return 'outage';
  if (err instanceof LlmContextOverflowError) return 'content';
  if (err instanceof LlmSkippedError) {
    switch (err.reason) {
      case 'unavailable':
        return 'outage';
      case 'consent':
      case 'config':
        return 'config';
      case 'too-large':
        return 'content';
      default:
        // A timeout, or a skip raised without a reason.
        return 'transient';
    }
  }

  if (typeof err !== 'object' || err === null) return 'transient';
  const e = err as { name?: unknown; status?: unknown; code?: unknown; cause?: unknown };

  // HTTP status carried by the Anthropic SDK's APIError and by the
  // OpenAI-compatible client: a 5xx or a 429 is the provider's problem.
  // A 401/403 (key missing, revoked or not allowed) or a 404 (unknown model or
  // wrong endpoint) is this machine's configuration, not the entry: every
  // entry would fail the same way, so none of them may be skipped for it.
  if (typeof e.status === 'number') {
    if (e.status === 401 || e.status === 403 || e.status === 404) return 'config';
    // A 400 is the provider refusing the request as invalid. Unless it is
    // about this entry's size, it is about how the request is built for this
    // model (a parameter the model does not take), and every entry would get
    // the same answer: retrying it, then skipping the entry, strands every
    // entry written while the setting is wrong (think-cli#129).
    if (e.status === 400) {
      const message = typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : '';
      return TOO_LARGE_400.test(message) ? 'content' : 'config';
    }
    return e.status >= 500 || e.status === 429 ? 'outage' : 'transient';
  }

  // The Anthropic SDK's connection failure. Its timeout subclass
  // (APIConnectionTimeoutError) reached a server that was merely slow, which
  // is the same case the router calls a tuning problem, not an outage.
  if (e.name === 'APIConnectionTimeoutError') return 'transient';
  if (e.name === 'APIConnectionError') return 'outage';

  if (hasNetworkCode(e) || hasNetworkCode(e.cause)) return 'outage';
  return 'transient';
}

function hasNetworkCode(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' && NETWORK_ERROR_CODES.has(code);
}

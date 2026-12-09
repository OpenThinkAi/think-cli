import { VAULT_KEY_ENV } from './vault/key.js';
import { EventsRetentionError, parseEventsRetentionDays } from './event-retention.js';
import { GlossaryError, loadServeGlossary, type ParsedGlossary } from '../lib/curation-glossary.js';

/**
 * Boot-time env validation, extracted from `index.ts` so it can be unit-tested.
 *
 * `runBootGuards` is fail-fast: it throws on the first violation rather
 * than collecting them all. `index.ts` catches and exits 1 with a clear
 * message; tests assert on the throw without spawning a subprocess.
 *
 * The production gate (AGT-029 AC #6) follows the standard Node convention
 * of `NODE_ENV=production`; every other knob in this package uses the
 * `THINK_*` prefix, but `NODE_ENV` is the industry-standard "are we in prod"
 * flag and the inconsistency is bounded to this one variable.
 */

export interface BootConfig {
  port: number;
  pollIntervalSeconds: number;
  /**
   * Per-poll wall-clock budget (ms) for a single connector poll, parsed from
   * `THINK_POLL_TIMEOUT_SECONDS` (seconds, matching `THINK_POLL_INTERVAL_SECONDS`)
   * and converted to ms here. The connector enriches each fetched item with
   * several sequential API calls, so a repo with many items in the ingest
   * window can exceed the 60s default and time out (discarding the whole
   * poll with no progress). Raising this lets large backfills complete.
   * `undefined` → the scheduler's built-in default.
   */
  pollTimeoutMs: number | undefined;
  /**
   * Operator-supplied peer-id override (`think serve --peer-id <value>`).
   * `undefined` when the flag was not passed — boot resolves to the
   * persisted value or auto-generates. AGT-385.
   */
  peerIdOverride: string | undefined;
  /**
   * The `THINK_CURATION_GLOSSARY` file, parsed (think-cli#122). `null` when
   * the variable is unset. Read once here and cached for the curator; a set
   * path that cannot be read fails the boot.
   */
  curationGlossary: ParsedGlossary | null;
  /**
   * Days an uncurated event row is kept (`THINK_EVENTS_RETENTION_DAYS`,
   * AGT-2894). Default 30; `0` keeps uncurated rows forever. Curated rows
   * have their payload cleared regardless.
   */
  eventsRetentionDays: number;
}

export interface BootGuardOptions {
  /** Override from the `--peer-id` flag on `think serve`. AGT-385. */
  peerIdOverride?: string;
}

// 4823 is unregistered by IANA, low-collision in dev environments, and
// near the existing `syncPort: 47821` namespace. Override via PORT env
// when the host needs something else (Railway / docker-compose).
const DEFAULT_PORT = 4823;
const DEFAULT_POLL_INTERVAL_SECONDS = 600;

export class BootGuardError extends Error {}

export function runBootGuards(
  env: NodeJS.ProcessEnv,
  opts: BootGuardOptions = {},
): BootConfig {
  if (!env.THINK_TOKEN) {
    throw new BootGuardError(
      'THINK_TOKEN env var is required (gates /v1/events, /v1/subscriptions, and /v1/subscriptions/:id/credential)',
    );
  }

  // Production gate: per AGT-029 AC #6, refuse to start in production
  // without the vault key. Dev (NODE_ENV unset, 'development', 'test',
  // anything-not-production) falls through to the dev-path file at
  // `~/.openthink/vault.key` inside `loadVaultKey`.
  if (env.NODE_ENV === 'production' && !env[VAULT_KEY_ENV]) {
    throw new BootGuardError(
      `${VAULT_KEY_ENV} env var is required when NODE_ENV=production ` +
        `(base64-encoded 32-byte key for the source credential vault)`,
    );
  }

  const port = parsePort(env.PORT);
  const pollIntervalSeconds = parsePollInterval(env.THINK_POLL_INTERVAL_SECONDS);
  const pollTimeoutMs = parsePollTimeoutMs(env.THINK_POLL_TIMEOUT_SECONDS);
  const peerIdOverride = parsePeerIdOverride(opts.peerIdOverride);
  const curationGlossary = parseCurationGlossary(env);
  let eventsRetentionDays: number;
  try {
    eventsRetentionDays = parseEventsRetentionDays(env.THINK_EVENTS_RETENTION_DAYS);
  } catch (err) {
    if (err instanceof EventsRetentionError) throw new BootGuardError(err.message);
    throw err;
  }

  return {
    port,
    pollIntervalSeconds,
    pollTimeoutMs,
    peerIdOverride,
    curationGlossary,
    eventsRetentionDays,
  };
}

// think-cli#122: a set THINK_CURATION_GLOSSARY must be readable. Failing
// here, with the variable named, beats curating every event without the
// glossary the operator meant to supply.
function parseCurationGlossary(env: NodeJS.ProcessEnv): ParsedGlossary | null {
  try {
    return loadServeGlossary(env);
  } catch (err) {
    if (err instanceof GlossaryError) throw new BootGuardError(err.message);
    throw err;
  }
}

// AGT-385: validate the `--peer-id` flag value at boot rather than at the
// sqlite write so a typo (whitespace-only, embedded newline) fails fast
// with a clear message instead of a cryptic SQL error later.
function parsePeerIdOverride(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new BootGuardError(
      '--peer-id must be a non-empty string (got whitespace-only value)',
    );
  }
  if (/[\s\r\n\t]/.test(trimmed)) {
    throw new BootGuardError(
      `--peer-id must not contain whitespace, got ${JSON.stringify(raw)}`,
    );
  }
  return trimmed;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new BootGuardError(`PORT must be an integer 1–65535, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function parsePollInterval(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_POLL_INTERVAL_SECONDS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new BootGuardError(
      `THINK_POLL_INTERVAL_SECONDS must be a positive integer, got ${JSON.stringify(raw)}`,
    );
  }
  return n;
}

// Reads THINK_POLL_TIMEOUT_SECONDS (seconds, for consistency with
// THINK_POLL_INTERVAL_SECONDS) and returns milliseconds. `undefined` (unset)
// lets the scheduler apply its own default; a set value must be a positive
// integer number of seconds.
function parsePollTimeoutMs(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new BootGuardError(
      `THINK_POLL_TIMEOUT_SECONDS must be a positive integer (seconds), got ${JSON.stringify(raw)}`,
    );
  }
  return n * 1000;
}

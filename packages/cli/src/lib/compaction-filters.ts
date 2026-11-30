/**
 * Shared filter parsing for `think compaction retry` / `backfill`
 * (think-cli#120, #121). The CLI validates with these so a typo is reported
 * before the daemon is asked, and the daemon validates again with the same
 * functions because its RPC is the boundary that touches the data.
 */

export class CompactionFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompactionFilterError';
  }
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Turn a `--since` / `--until` value into an ISO-8601 bound that compares
 * correctly against an entry's `ts` as a string.
 *
 * A bare date (`2026-11-01`) means that whole UTC day: as `since` it is the
 * day's first instant (inclusive); as `until` it is the first instant of the
 * NEXT day, so `--until 2026-11-01` includes everything written on the 1st.
 * A full timestamp is used as given (`since` inclusive, `until` exclusive).
 */
export function parseDateBound(raw: string, which: 'since' | 'until'): string {
  const value = raw.trim();
  const ms = Date.parse(DATE_ONLY.test(value) ? `${value}T00:00:00.000Z` : value);
  if (!Number.isFinite(ms)) {
    throw new CompactionFilterError(
      `--${which} must be a date (YYYY-MM-DD) or an ISO-8601 timestamp (got ${value.slice(0, 40)})`,
    );
  }
  const shifted = which === 'until' && DATE_ONLY.test(value) ? ms + 24 * 60 * 60 * 1000 : ms;
  return new Date(shifted).toISOString();
}

/** The values `think compaction retry --reason` accepts. */
export const RETRY_REASONS = ['retries-exhausted', 'content-fault', 'unrecorded'] as const;
export type RetryReason = (typeof RETRY_REASONS)[number];

export function parseRetryReason(raw: string): RetryReason {
  const value = raw.trim().toLowerCase();
  if ((RETRY_REASONS as readonly string[]).includes(value)) return value as RetryReason;
  throw new CompactionFilterError(
    `--reason must be one of: ${RETRY_REASONS.join(', ')} (got ${raw.trim().slice(0, 40)})`,
  );
}

/** A positive integer `--limit`, bounded so one command cannot queue without end. */
export function parseLimit(raw: string | number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new CompactionFilterError(`--limit must be an integer from 1 to ${max} (got ${String(raw).slice(0, 20)})`);
  }
  return n;
}

/** Most entries one `think compaction retry` will put back in the queue. */
export const RETRY_MAX_LIMIT = 10_000;
/** Most entries one `think compaction backfill` run will take. */
export const BACKFILL_MAX_LIMIT = 50_000;
/** Entries a backfill takes when `--limit` is not given. */
export const BACKFILL_DEFAULT_LIMIT = 100;

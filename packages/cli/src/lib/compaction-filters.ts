/**
 * Filters specific to `think compaction retry` / `backfill` (think-cli#120,
 * #121). Date and limit parsing shared with other commands lives in
 * `entry-filters.ts`.
 */

import { EntryFilterError } from './entry-filters.js';

/** The values `think compaction retry --reason` accepts. */
export const RETRY_REASONS = ['retries-exhausted', 'content-fault', 'unrecorded'] as const;
export type RetryReason = (typeof RETRY_REASONS)[number];

export function parseRetryReason(raw: string): RetryReason {
  const value = raw.trim().toLowerCase();
  if ((RETRY_REASONS as readonly string[]).includes(value)) return value as RetryReason;
  throw new EntryFilterError(
    `--reason must be one of: ${RETRY_REASONS.join(', ')} (got ${raw.trim().slice(0, 40)})`,
  );
}

/** Most entries one `think compaction retry` will put back in the queue. */
export const RETRY_MAX_LIMIT = 10_000;
/** Most entries one `think compaction backfill` run will take. */
export const BACKFILL_MAX_LIMIT = 50_000;
/** Entries a backfill takes when `--limit` is not given. */
export const BACKFILL_DEFAULT_LIMIT = 100;

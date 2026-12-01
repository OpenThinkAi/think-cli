/**
 * The selectors of a bulk `think delete` (think-cli#128): `--author`,
 * `--since`, `--until`, `--source`, with `--match` and `--limit` as optional
 * refinements. One parser, used by the CLI (so a typo is reported before the
 * daemon is asked) and again by the daemon handler (its RPC is the boundary
 * that hides data on every peer).
 *
 * A blank value is an error, never "no filter": `--author ""` must not
 * quietly select every author.
 */

import { EntryFilterError, parseDateBound, parseLimit } from './entry-filters.js';

/** Most entries one bulk run hides. A larger selection is worked off in several runs. */
export const BULK_DELETE_MAX = 10_000;

const MAX_SELECTOR_VALUE_CHARS = 200;

export interface BulkSelectors {
  author?: string;
  /** ISO-8601, inclusive. */
  since?: string;
  /** ISO-8601, exclusive. */
  until?: string;
  /** Prefix of a `source_ids` element, e.g. `github:`. */
  source?: string;
  /** Content substring, as `--match` has always matched it. */
  match?: string;
  limit: number;
}

/** The raw values as flags or RPC params carry them. `undefined` = not given. */
export interface RawBulkSelectors {
  author?: unknown;
  since?: unknown;
  until?: unknown;
  source?: unknown;
  match?: unknown;
  limit?: unknown;
}

function text(raw: unknown, flag: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new EntryFilterError(`--${flag} needs a value; an empty one would not narrow the selection`);
  }
  if (raw.length > MAX_SELECTOR_VALUE_CHARS) {
    throw new EntryFilterError(`--${flag} is longer than ${MAX_SELECTOR_VALUE_CHARS} characters`);
  }
  return raw;
}

/** True when any selector that makes a run a bulk run is present. */
export function hasBulkSelector(raw: RawBulkSelectors): boolean {
  return raw.author !== undefined || raw.since !== undefined || raw.until !== undefined || raw.source !== undefined;
}

/** Validate and normalise. Throws {@link EntryFilterError} naming the flag at fault. */
export function parseBulkSelectors(raw: RawBulkSelectors): BulkSelectors {
  if (!hasBulkSelector(raw)) {
    throw new EntryFilterError('give at least one of --author, --since, --until or --source');
  }
  const author = text(raw.author, 'author')?.trim();
  const source = text(raw.source, 'source')?.trim();
  const match = text(raw.match, 'match');
  const sinceRaw = text(raw.since, 'since');
  const untilRaw = text(raw.until, 'until');
  const since = sinceRaw === undefined ? undefined : parseDateBound(sinceRaw, 'since');
  const until = untilRaw === undefined ? undefined : parseDateBound(untilRaw, 'until');
  if (since !== undefined && until !== undefined && since >= until) {
    throw new EntryFilterError('--since must be earlier than --until');
  }
  if (raw.limit !== undefined && typeof raw.limit !== 'string' && typeof raw.limit !== 'number') {
    throw new EntryFilterError('--limit must be a number');
  }
  const limit = raw.limit === undefined ? BULK_DELETE_MAX : parseLimit(raw.limit, BULK_DELETE_MAX);
  return {
    ...(author !== undefined ? { author } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(match !== undefined ? { match } : {}),
    limit,
  };
}

/** The selection as one line of text, stored with the batch so it can be recognised later. */
export function describeSelectors(s: BulkSelectors): string {
  const parts: string[] = [];
  if (s.author !== undefined) parts.push(`author=${s.author}`);
  if (s.source !== undefined) parts.push(`source=${s.source}`);
  if (s.since !== undefined) parts.push(`since=${s.since}`);
  if (s.until !== undefined) parts.push(`until=${s.until}`);
  if (s.match !== undefined) parts.push(`match=${JSON.stringify(s.match)}`);
  return parts.join(' ');
}

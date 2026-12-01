/**
 * Filter parsing shared by the commands that select entries by date and
 * count: `think compaction retry` / `backfill` (think-cli#120, #121) and
 * `think delete` (think-cli#128). The CLI validates with these so a typo is
 * reported before the daemon is asked, and the daemon validates again with
 * the same functions because its RPC is the boundary that touches the data.
 */

export class EntryFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EntryFilterError';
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
    throw new EntryFilterError(
      `--${which} must be a date (YYYY-MM-DD) or an ISO-8601 timestamp (got ${value.slice(0, 40)})`,
    );
  }
  const shifted = which === 'until' && DATE_ONLY.test(value) ? ms + 24 * 60 * 60 * 1000 : ms;
  return new Date(shifted).toISOString();
}

/** A positive integer `--limit`, bounded so one command cannot queue without end. */
export function parseLimit(raw: string | number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new EntryFilterError(`--limit must be an integer from 1 to ${max} (got ${String(raw).slice(0, 20)})`);
  }
  return n;
}

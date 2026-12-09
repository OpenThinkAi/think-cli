import type { Database } from './db.js';

/**
 * Event retention for the proxy `events` table (AGT-2894).
 *
 * Connector payloads are raw source content: for a Slack huddle or a
 * meeting, a verbatim transcript with speaker names. The proxy needs a
 * payload only until the curator has turned it into memories, so:
 *
 *   - Once a row is curated (`curated_at` set), its payload is cleared.
 *     The row itself stays: `events_sub_id_unique` dedups re-emitted ids
 *     on it, and dropping the row would let a connector replaying an old
 *     id get it curated a second time.
 *   - A row that is never curated is deleted once it is older than the
 *     retention window (`THINK_EVENTS_RETENTION_DAYS`, default 30 days;
 *     0 keeps uncurated rows forever).
 *
 * `payload_json` is `NOT NULL` in a `STRICT` table, so "cleared" means the
 * JSON text `null`: `GET /v1/events` still parses it, and returns
 * `payload: null` for the row.
 *
 * `purgeEventsBefore` is the operator's hammer (`think serve purge
 * --before <date>`): it deletes every row, curated or not, ingested
 * before a date.
 */

/** Default window, in days, after which an uncurated event row is deleted. */
export const DEFAULT_EVENTS_RETENTION_DAYS = 30;

/** Env var that sets the retention window. */
export const ENV_EVENTS_RETENTION_DAYS = 'THINK_EVENTS_RETENTION_DAYS';

/** The value a cleared payload holds. */
export const CLEARED_PAYLOAD_JSON = 'null';

const DAY_MS = 24 * 60 * 60 * 1000;

export class EventsRetentionError extends Error {}

/**
 * Parse `THINK_EVENTS_RETENTION_DAYS`. Unset or empty → the default (30).
 * Otherwise a non-negative integer; `0` keeps uncurated rows forever.
 * Throws `EventsRetentionError` on anything else.
 */
export function parseEventsRetentionDays(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_EVENTS_RETENTION_DAYS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new EventsRetentionError(
      `${ENV_EVENTS_RETENTION_DAYS} must be a non-negative integer number of days (0 keeps uncurated events forever), got ${JSON.stringify(raw)}`,
    );
  }
  return n;
}

export interface PruneResult {
  /** Curated rows whose payload was cleared by this pass. */
  payloads_cleared: number;
  /** Uncurated rows deleted for being older than the retention window. */
  uncurated_deleted: number;
}

/**
 * One prune pass: clear the payload of every curated row that still has
 * one, then (when `retentionDays > 0`) delete uncurated rows ingested more
 * than `retentionDays` days before `now`. Runs in one transaction.
 */
export function pruneEvents(
  db: Database,
  opts: { retentionDays: number; now?: Date },
): PruneResult {
  const now = opts.now ?? new Date();
  db.exec('BEGIN');
  try {
    const cleared = db
      .prepare(
        'UPDATE events SET payload_json = ? WHERE curated_at IS NOT NULL AND payload_json != ?',
      )
      .run(CLEARED_PAYLOAD_JSON, CLEARED_PAYLOAD_JSON);
    let deleted = 0;
    if (opts.retentionDays > 0) {
      const cutoff = new Date(now.getTime() - opts.retentionDays * DAY_MS).toISOString();
      const r = db
        .prepare('DELETE FROM events WHERE curated_at IS NULL AND created_at < ?')
        .run(cutoff);
      deleted = Number(r.changes);
    }
    db.exec('COMMIT');
    return { payloads_cleared: Number(cleared.changes), uncurated_deleted: deleted };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Delete every event row (and its payload) ingested before `before`,
 * curated or not. Returns the number of rows deleted.
 */
export function purgeEventsBefore(db: Database, before: Date): number {
  if (Number.isNaN(before.getTime())) {
    throw new EventsRetentionError('purge date is not a valid date');
  }
  const r = db.prepare('DELETE FROM events WHERE created_at < ?').run(before.toISOString());
  return Number(r.changes);
}

/**
 * Parse the `--before` value of `think serve purge`. Accepts a date
 * (`2026-11-01`, read as midnight UTC) or a full ISO timestamp. Throws
 * `EventsRetentionError` on anything `Date` cannot read.
 */
export function parsePurgeBefore(raw: string): Date {
  const trimmed = raw.trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? new Date(`${trimmed}T00:00:00.000Z`)
    : new Date(trimmed);
  if (trimmed === '' || Number.isNaN(d.getTime())) {
    throw new EventsRetentionError(
      `--before must be a date such as 2026-11-01 or an ISO timestamp, got ${JSON.stringify(raw)}`,
    );
  }
  return d;
}

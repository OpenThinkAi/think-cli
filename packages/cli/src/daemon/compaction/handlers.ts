/**
 * Daemon RPC handlers for `think compaction …` (think-cli#120, #121).
 *
 * These run in the daemon because the daemon owns the compaction queue: a
 * re-queue has to land in the live in-memory queue, not just flip a status
 * column that nothing is watching.
 *
 * Every handler validates its params here, whatever the CLI already checked:
 * the socket is the boundary that touches the data.
 */

import fs from 'node:fs';
import { getCortexDb } from '../../db/engrams.js';
import { getConfig } from '../../lib/config.js';
import {
  CompactionFilterError,
  parseDateBound,
  parseLimit,
  parseRetryReason,
  type RetryReason,
} from '../../lib/compaction-filters.js';
import { getIndexDbPath, sanitizeName } from '../../lib/paths.js';
import { sanitizeForLog } from '../../lib/sanitize.js';
import { daemonLog } from '../log.js';
import { compactionQueue } from './queue.js';

/** Most entries one `think compaction retry` will put back in the queue. */
export const RETRY_MAX_LIMIT = 10_000;

export interface CompactionRetryResult {
  /** `permanently_skipped` entries matching the filters. */
  matched: number;
  /** The same entries by recorded reason. */
  by_reason: Record<RetryReason, number>;
  /** How many were put back in the queue (0 on a dry run). */
  requeued: number;
  /** Matching entries left alone because `limit` was reached. */
  over_limit: number;
  dry_run: boolean;
}

function requireCortex(params: Record<string, unknown>): string {
  const cortexRaw = params['cortex'];
  if (typeof cortexRaw !== 'string' || cortexRaw.length === 0) {
    throw new Error("invalid field 'cortex': must be a non-empty string");
  }
  const safeCortex = sanitizeName(cortexRaw);
  if (!fs.existsSync(getIndexDbPath(safeCortex))) {
    throw new Error(`cortex '${safeCortex}' not found`);
  }
  return safeCortex;
}

function optionalString(params: Record<string, unknown>, field: string): string | undefined {
  const value = params[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`invalid field '${field}': must be a non-empty string`);
  }
  return value.trim();
}

/** Re-throw a filter problem as the plain Error the RPC layer reports. */
function parseOrThrow<T>(parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    if (err instanceof CompactionFilterError) throw new Error(err.message);
    throw err;
  }
}

/**
 * `compaction_retry` — put `permanently_skipped` entries back in the queue.
 *
 * Params: cortex (required); dry_run (boolean); since (date or ISO
 * timestamp, inclusive); author; reason (`retries-exhausted` |
 * `content-fault` | `unrecorded`); limit (1..RETRY_MAX_LIMIT).
 *
 * `unrecorded` selects rows skipped before the reason was stored (think
 * before 3.5.0), which have no way to say why they were skipped.
 *
 * A dry run reads only. A real run clears nothing itself: each entry goes
 * through `CompactionQueue.enqueue`, which sets `queued` and clears the
 * reason, oldest first. Refused while `compaction.enabled` is false, because
 * the queue would then drain the entries back to pending without compacting
 * them and the record that they had been skipped would be lost.
 */
export function handleCompactionRetry(params: Record<string, unknown>): CompactionRetryResult {
  const safeCortex = requireCortex(params);
  const dryRun = params['dry_run'] === true;
  const sinceRaw = optionalString(params, 'since');
  const author = optionalString(params, 'author');
  const reasonRaw = optionalString(params, 'reason');
  const since = sinceRaw === undefined ? undefined : parseOrThrow(() => parseDateBound(sinceRaw, 'since'));
  const reason = reasonRaw === undefined ? undefined : parseOrThrow(() => parseRetryReason(reasonRaw));
  const limitRaw = params['limit'];
  const limit = limitRaw === undefined || limitRaw === null
    ? RETRY_MAX_LIMIT
    : parseOrThrow(() => parseLimit(limitRaw as string | number, RETRY_MAX_LIMIT));

  if (!dryRun && getConfig().compaction?.enabled === false) {
    throw new Error(
      'compaction is disabled on this machine (compaction.enabled is false), so nothing would be compacted. ' +
      'Enable it first, or use --dry-run to count.',
    );
  }

  const where: string[] = ["compaction_status = 'permanently_skipped'", 'deleted_at IS NULL'];
  const args: string[] = [];
  if (since !== undefined) {
    where.push('ts >= ?');
    args.push(since);
  }
  if (author !== undefined) {
    where.push('author = ?');
    args.push(author);
  }
  if (reason === 'unrecorded') {
    where.push('compaction_skip_reason IS NULL');
  } else if (reason !== undefined) {
    where.push('compaction_skip_reason = ?');
    args.push(reason);
  }

  const db = getCortexDb(safeCortex);
  const rows = db.prepare(
    `SELECT id, compaction_skip_reason AS reason FROM memories WHERE ${where.join(' AND ')} ORDER BY ts ASC, id ASC`,
  ).all(...args) as { id: string; reason: string | null }[];

  const byReason: Record<RetryReason, number> = { 'retries-exhausted': 0, 'content-fault': 0, unrecorded: 0 };
  for (const row of rows) {
    if (row.reason === 'retries-exhausted' || row.reason === 'content-fault') byReason[row.reason] += 1;
    else byReason.unrecorded += 1;
  }

  let requeued = 0;
  if (!dryRun) {
    for (const row of rows.slice(0, limit)) {
      if (compactionQueue.enqueue(row.id, safeCortex)) requeued += 1;
    }
    daemonLog(
      'compaction-queue',
      `retry: re-queued ${requeued} of ${rows.length} permanently skipped entries in cortex '${sanitizeForLog(safeCortex)}'` +
      ` (retries-exhausted=${byReason['retries-exhausted']}, content-fault=${byReason['content-fault']}, unrecorded=${byReason.unrecorded})`,
    );
  }

  return {
    matched: rows.length,
    by_reason: byReason,
    requeued,
    over_limit: Math.max(0, rows.length - limit),
    dry_run: dryRun,
  };
}

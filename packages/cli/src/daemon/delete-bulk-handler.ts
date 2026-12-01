/**
 * Daemon endpoints behind bulk `think delete` (think-cli#128).
 *
 *   delete_bulk     select entries by author / date / source (optionally
 *                   narrowed by a content match), then either report what
 *                   would go (`dry_run`) or soft-delete them as one batch
 *   delete_restore  undo a batch by id
 *   delete_batches  list the batches this peer knows
 *
 * A bulk run hides the selected entries here and enqueues one `delete-batch`
 * L1 line per {@link MAX_BATCH_LINE_IDS} entries, all in ONE transaction and
 * with ONE push notification, so the whole run reaches the cortex as a single
 * small append. See `lib/delete-batches.ts` for the line format, who applies
 * it and what older peers do with it.
 *
 * What a bulk run covers: live `kind=memory` entries only. Retros, events and
 * long-term entries are never selected, whatever the filters say.
 *
 * `--source` and the index: an entry's `source_ids` reach a peer's index only
 * on some ingest paths (the pull loop dropped them through 3.9.0), so a row
 * can have an empty list while its L1 line names a source. The source filter
 * therefore also reads the L1 lines and accepts an entry when either says it
 * matches. Reading L1 is read-only.
 */

import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { getCortexDb } from '../db/engrams.js';
import { pageSource } from '../lib/compaction-scan.js';
import { getConfig, getPeerId } from '../lib/config.js';
import {
  applyDeleteOpNoTx,
  isBatchId,
  listDeleteBatches,
  newBatchId,
  restoreBatchNoTx,
  serializeDeleteBatch,
  serializeRestoreBatch,
  DELETE_BATCH_KIND,
  MAX_BATCH_LINE_IDS,
  RESTORE_BATCH_KIND,
  type DeleteBatchOp,
  type DeleteBatchSummary,
  type RestoreBatchOp,
  type RestoreOutcome,
} from '../lib/delete-batches.js';
import {
  describeSelectors,
  parseBulkSelectors,
  type BulkSelectors,
} from '../lib/delete-selectors.js';
import { EntryFilterError } from '../lib/entry-filters.js';
import { enqueueL1Outbox } from '../lib/l1-page.js';
import { getIndexDbPath, sanitizeName } from '../lib/paths.js';
import { pushDebouncer } from './push-debouncer.js';

/** Entries shown as a sample in a dry run. */
const SAMPLE_SIZE = 5;

interface Candidate {
  id: string;
  ts: string;
  author: string;
  source_ids: string | null;
}

export interface BulkDeletePlan {
  cortex: string;
  /** Live memories matching the selectors. */
  total_matching: number;
  /** How many of them this run takes (oldest first, up to the limit). */
  selected: number;
  limit: number;
  /** Live memories in the cortex, so "everything" is recognisable. */
  live_total: number;
  by_author: { author: string; count: number }[];
  by_month: { month: string; count: number }[];
  /** Earliest and latest `ts` among the selected entries. */
  from: string | null;
  to: string | null;
  sample: { id: string; ts: string; author: string; content: string }[];
  selector: string;
}

export interface BulkDeleteResult extends BulkDeletePlan {
  dry_run: boolean;
  /** Entries hidden by this run. 0 on a dry run. */
  deleted: number;
  /** Set when entries were deleted: the id to restore them by. */
  batch_id: string | null;
  /** L1 lines enqueued for the batch. */
  lines: number;
}

function requireCortex(params: Record<string, unknown>): string {
  const raw = params['cortex'];
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error("invalid field 'cortex': must be a non-empty string");
  }
  const safe = sanitizeName(raw);
  if (!fs.existsSync(getIndexDbPath(safe))) throw new Error(`cortex '${safe}' not found`);
  return safe;
}

function parseOrThrow<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof EntryFilterError) throw new Error(`delete: ${err.message}`);
    throw err;
  }
}

function sourceIdsMatch(raw: unknown, prefix: string): boolean {
  return Array.isArray(raw) && raw.some((v) => typeof v === 'string' && v.startsWith(prefix));
}

/** Ids whose L1 line names a source id starting with `prefix`. Read-only. */
function idsMatchingSourceInL1(safeCortex: string, prefix: string): Set<string> {
  const out = new Set<string>();
  const source = pageSource(safeCortex);
  for (const page of source.pages) {
    const raw = source.read(page);
    if (raw === null) continue;
    for (const line of raw.split('\n')) {
      // Cheap pre-filter before the JSON parse.
      if (!line.includes(prefix)) continue;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (typeof parsed.id === 'string' && sourceIdsMatch(parsed.source_ids, prefix)) out.add(parsed.id);
      } catch {
        /* malformed line: skip */
      }
    }
  }
  return out;
}

function parseStoredSourceIds(raw: string | null): unknown {
  if (!raw) return [];
  try {
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

/** Live `kind=memory` rows matching the selectors, oldest first. */
function selectCandidates(safeCortex: string, selectors: BulkSelectors): Candidate[] {
  const db = getCortexDb(safeCortex);
  const where = ["deleted_at IS NULL", "(kind IS NULL OR kind = 'memory')"];
  const args: string[] = [];
  if (selectors.author !== undefined) {
    where.push('author = ?');
    args.push(selectors.author);
  }
  if (selectors.since !== undefined) {
    where.push('ts >= ?');
    args.push(selectors.since);
  }
  if (selectors.until !== undefined) {
    where.push('ts < ?');
    args.push(selectors.until);
  }
  if (selectors.match !== undefined) {
    // Same expression `think delete --match` has always used.
    where.push('content LIKE ?');
    args.push(`%${selectors.match}%`);
  }
  const rows = db
    .prepare(`SELECT id, ts, author, source_ids FROM memories WHERE ${where.join(' AND ')} ORDER BY ts ASC, id ASC`)
    .all(...args) as unknown as Candidate[];
  if (selectors.source === undefined) return rows;

  const prefix = selectors.source;
  const inL1 = idsMatchingSourceInL1(safeCortex, prefix);
  return rows.filter((r) => inL1.has(r.id) || sourceIdsMatch(parseStoredSourceIds(r.source_ids), prefix));
}

function countBy<T>(items: T[], key: (item: T) => string): { key: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts.entries()].map(([k, count]) => ({ key: k, count }));
}

function buildPlan(safeCortex: string, selectors: BulkSelectors, matching: Candidate[]): BulkDeletePlan {
  const db = getCortexDb(safeCortex);
  const selected = matching.slice(0, selectors.limit);
  const liveTotal = (
    db
      .prepare("SELECT COUNT(*) AS n FROM memories WHERE deleted_at IS NULL AND (kind IS NULL OR kind = 'memory')")
      .get() as { n: number }
  ).n;

  // An even spread across the selection, so a sample shows more than its oldest end.
  const step = Math.max(1, Math.floor(selected.length / SAMPLE_SIZE));
  const sampleIds = selected.filter((_, i) => i % step === 0).slice(0, SAMPLE_SIZE).map((c) => c.id);
  const contentOf = db.prepare('SELECT content FROM memories WHERE id = ?');
  const sample = sampleIds.map((id) => {
    const c = selected.find((s) => s.id === id)!;
    const row = contentOf.get(id) as { content: string } | undefined;
    return { id, ts: c.ts, author: c.author, content: row?.content ?? '' };
  });

  return {
    cortex: safeCortex,
    total_matching: matching.length,
    selected: selected.length,
    limit: selectors.limit,
    live_total: liveTotal,
    by_author: countBy(selected, (c) => c.author)
      .map(({ key, count }) => ({ author: key, count }))
      .sort((a, b) => b.count - a.count),
    by_month: countBy(selected, (c) => c.ts.slice(0, 7))
      .map(({ key, count }) => ({ month: key, count }))
      .sort((a, b) => a.month.localeCompare(b.month)),
    from: selected[0]?.ts ?? null,
    to: selected[selected.length - 1]?.ts ?? null,
    sample,
    selector: describeSelectors(selectors),
  };
}

/**
 * Daemon `delete_bulk`.
 *
 * Params: cortex (required); author, since, until, source, match, limit (the
 * selectors, validated by `parseBulkSelectors`; at least one of author /
 * since / until / source); dry_run (boolean); expect (number).
 *
 * `dry_run: true` reports the plan and writes nothing: not L2, not the
 * outbox, not L1.
 *
 * A real run must pass `expect`, the `selected` count of the plan the caller
 * showed the user. If the selection now takes a different number of entries
 * the run is refused, so a confirmation always refers to what is deleted.
 */
export function handleDeleteBulk(params: Record<string, unknown>): BulkDeleteResult {
  const safeCortex = requireCortex(params);
  const selectors = parseOrThrow(() =>
    parseBulkSelectors({
      author: params['author'],
      since: params['since'],
      until: params['until'],
      source: params['source'],
      match: params['match'],
      limit: params['limit'],
    }),
  );
  const dryRun = params['dry_run'] === true;

  const matching = selectCandidates(safeCortex, selectors);
  const plan = buildPlan(safeCortex, selectors, matching);
  if (dryRun || plan.selected === 0) {
    return { ...plan, dry_run: dryRun, deleted: 0, batch_id: null, lines: 0 };
  }

  const expect = params['expect'];
  if (typeof expect !== 'number' || !Number.isInteger(expect)) {
    throw new Error("delete: a bulk delete needs 'expect', the entry count shown by its dry run");
  }
  if (expect !== plan.selected) {
    throw new Error(
      `delete: the selection changed since it was previewed (${expect} entries then, ${plan.selected} now); run it again`,
    );
  }

  const now = new Date();
  const op: DeleteBatchOp = {
    kind: DELETE_BATCH_KIND,
    batchId: newBatchId(now),
    ids: matching.slice(0, selectors.limit).map((c) => c.id),
    deletedAt: now.toISOString(),
    author: getConfig().cortex?.author ?? null,
    originPeerId: getPeerId(),
    selector: plan.selector,
  };
  const lines = serializeDeleteBatch(op);

  // The L2 change and every L1 line land together or not at all.
  const db = getCortexDb(safeCortex);
  let deleted = 0;
  db.exec('BEGIN');
  try {
    deleted = applyBatchLocally(db, op);
    for (const l of lines) enqueueL1Outbox(db, l.id, l.line, op.deletedAt);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  // One notification for the whole run: the debouncer drains every line into
  // one L1 append and one push.
  pushDebouncer.notify(safeCortex);

  return { ...plan, dry_run: false, deleted, batch_id: op.batchId, lines: lines.length };
}

/** Apply a whole batch here, in the per-line chunks a peer applies on pull. */
function applyBatchLocally(db: DatabaseSync, op: DeleteBatchOp): number {
  let deleted = 0;
  for (let i = 0; i < op.ids.length; i += MAX_BATCH_LINE_IDS) {
    deleted += applyDeleteOpNoTx(db, { ...op, ids: op.ids.slice(i, i + MAX_BATCH_LINE_IDS) }).deleted;
  }
  return deleted;
}

export interface RestoreResult extends RestoreOutcome {
  cortex: string;
  batch_id: string;
}

/**
 * Daemon `delete_restore`. Params: cortex, batch_id.
 *
 * Makes a batch's entries visible again here and enqueues one `restore-batch`
 * line so every peer that applied the batch does the same. An entry erased by
 * `think forget` has no row and is not brought back; one deleted again since
 * the batch stays deleted.
 */
export function handleDeleteRestore(params: Record<string, unknown>): RestoreResult {
  const safeCortex = requireCortex(params);
  const batchId = params['batch_id'];
  if (!isBatchId(batchId)) {
    throw new Error("delete: 'batch_id' must look like del-YYYYMMDD-xxxxxxxx (see think delete --batches)");
  }
  const op: RestoreBatchOp = {
    kind: RESTORE_BATCH_KIND,
    batchId,
    ts: new Date().toISOString(),
    author: getConfig().cortex?.author ?? null,
    originPeerId: getPeerId(),
  };

  const db = getCortexDb(safeCortex);
  let outcome: RestoreOutcome;
  db.exec('BEGIN');
  try {
    outcome = restoreBatchNoTx(db, op);
    if (outcome.known && !outcome.alreadyRestored) {
      const l = serializeRestoreBatch(op);
      enqueueL1Outbox(db, l.id, l.line, op.ts);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  if (outcome.known && !outcome.alreadyRestored) pushDebouncer.notify(safeCortex);
  return { cortex: safeCortex, batch_id: batchId, ...outcome };
}

/** Daemon `delete_batches`. Params: cortex. The 20 most recent batches known here. */
export function handleDeleteBatches(params: Record<string, unknown>): { cortex: string; batches: DeleteBatchSummary[] } {
  const safeCortex = requireCortex(params);
  return { cortex: safeCortex, batches: listDeleteBatches(getCortexDb(safeCortex), 20) };
}

/**
 * Bulk soft deletes and their undo (think-cli#128).
 *
 * A `think delete` run that selects entries by author, date or source hides
 * many entries at once. Writing the usual soft-delete line for each (the whole
 * entry repeated with `deleted_at` set) would append megabytes to the cortex
 * for a cleanup of a few thousand entries. A batch run writes one L1 line per
 * {@link MAX_BATCH_LINE_IDS} entries instead, naming them by id:
 *
 *   {"kind":"delete-batch","id":"del-20261130-3f9a2c1b/0",
 *    "batch_id":"del-20261130-3f9a2c1b","ids":["…","…"],
 *    "ts":"…","deleted_at":"…","author":"matt","origin_peer_id":"peer-1",
 *    "reason":"user_delete","selector":"author=proxy source=github:"}
 *
 * and a restore is one line that names the batch, not the entries:
 *
 *   {"kind":"restore-batch","id":"res-del-20261130-3f9a2c1b",
 *    "batch_id":"del-20261130-3f9a2c1b","ts":"…","author":"matt",
 *    "origin_peer_id":"peer-1"}
 *
 * Both are soft-delete operations: they set and clear `deleted_at` on rows a
 * peer already has. Nothing is removed (that is `think forget`), and a restore
 * cannot bring back a forgotten entry because that row no longer exists.
 *
 * Why a restore names only the batch: a restore line can then undo exactly
 * what a known batch did and nothing else. It cannot un-hide an entry that
 * was deleted some other way, and a row is un-hidden only while its
 * `deleted_at` still equals the batch's, so an entry deleted again later
 * stays deleted.
 *
 * Peers before this change: neither line has a `content` field, so their
 * daemon pull loop, `think reindex` and sync adapters skip it (each requires
 * a string `content`), and their compaction scan skips any kind other than
 * `memory`. Nothing errors, and nothing is applied: the entries stay visible
 * on that peer until it upgrades and runs `think reindex`.
 *
 * Where the lines travel: L1 only (the git cortex branch, through the
 * outbox), read by the daemon pull loop and `think reindex`. That is the same
 * reach the single-entry soft-delete line has. The git and local-fs
 * SyncAdapters and the hub do not carry soft deletes of either form.
 *
 * Local state: `delete_batches` and `delete_batch_members` record which
 * entries each batch covered. Applying a line is idempotent, which matters
 * because the pull loop re-reads a page's lines on every commit that touches
 * the page.
 */

import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const DELETE_BATCH_KIND = 'delete-batch' as const;
export const RESTORE_BATCH_KIND = 'restore-batch' as const;

/** Most entry ids one `delete-batch` line names; a larger run writes several lines. */
export const MAX_BATCH_LINE_IDS = 500;

const BATCH_ID = /^del-\d{8}-[0-9a-f]{8}$/;
const MAX_ID_CHARS = 200;
const MAX_SELECTOR_CHARS = 300;

export interface DeleteBatchOp {
  kind: typeof DELETE_BATCH_KIND;
  batchId: string;
  ids: string[];
  deletedAt: string;
  author: string | null;
  originPeerId: string | null;
  selector: string | null;
}

export interface RestoreBatchOp {
  kind: typeof RESTORE_BATCH_KIND;
  batchId: string;
  ts: string;
  author: string | null;
  originPeerId: string | null;
}

export type DeleteOp = DeleteBatchOp | RestoreBatchOp;

/** A fresh batch id: `del-<UTC date>-<8 hex>`. */
export function newBatchId(now: Date = new Date()): string {
  return `del-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(4).toString('hex')}`;
}

export function isBatchId(value: unknown): value is string {
  return typeof value === 'string' && BATCH_ID.test(value);
}

/**
 * The L1 lines for one batch: one line per {@link MAX_BATCH_LINE_IDS} ids,
 * each with its outbox key (the line's own `id`). No trailing newlines.
 */
export function serializeDeleteBatch(op: DeleteBatchOp): { id: string; line: string }[] {
  const out: { id: string; line: string }[] = [];
  for (let i = 0; i < op.ids.length; i += MAX_BATCH_LINE_IDS) {
    const id = `${op.batchId}/${i / MAX_BATCH_LINE_IDS}`;
    out.push({
      id,
      line: JSON.stringify({
        kind: DELETE_BATCH_KIND,
        id,
        batch_id: op.batchId,
        ids: op.ids.slice(i, i + MAX_BATCH_LINE_IDS),
        ts: op.deletedAt,
        deleted_at: op.deletedAt,
        ...(op.author ? { author: op.author } : {}),
        ...(op.originPeerId ? { origin_peer_id: op.originPeerId } : {}),
        reason: 'user_delete',
        ...(op.selector ? { selector: op.selector.slice(0, MAX_SELECTOR_CHARS) } : {}),
      }),
    });
  }
  return out;
}

export function serializeRestoreBatch(op: RestoreBatchOp): { id: string; line: string } {
  const id = `res-${op.batchId}`;
  return {
    id,
    line: JSON.stringify({
      kind: RESTORE_BATCH_KIND,
      id,
      batch_id: op.batchId,
      ts: op.ts,
      ...(op.author ? { author: op.author } : {}),
      ...(op.originPeerId ? { origin_peer_id: op.originPeerId } : {}),
    }),
  };
}

function isoOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : null;
}

function shortString(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;
}

/**
 * Read an already-JSON-decoded L1 line as a batch operation. Returns null for
 * anything else, including a malformed batch line: a line read from a shared
 * cortex is untrusted input, so every field is checked and capped here.
 */
export function parseDeleteOp(obj: unknown): DeleteOp | null {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null;
  const o = obj as Record<string, unknown>;
  if (o['kind'] !== DELETE_BATCH_KIND && o['kind'] !== RESTORE_BATCH_KIND) return null;
  if (!isBatchId(o['batch_id'])) return null;
  const author = shortString(o['author'], MAX_ID_CHARS);
  const originPeerId = shortString(o['origin_peer_id'], MAX_ID_CHARS);

  if (o['kind'] === RESTORE_BATCH_KIND) {
    const ts = isoOrNull(o['ts']);
    if (ts === null) return null;
    return { kind: RESTORE_BATCH_KIND, batchId: o['batch_id'], ts, author, originPeerId };
  }

  const deletedAt = isoOrNull(o['deleted_at']);
  if (deletedAt === null || !Array.isArray(o['ids'])) return null;
  // The line is untrusted: a Set keeps the duplicate check cheap however long the array is.
  const unique = new Set<string>();
  for (const v of o['ids']) {
    if (unique.size >= MAX_BATCH_LINE_IDS) break;
    if (typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_CHARS) unique.add(v);
  }
  const ids = [...unique];
  if (ids.length === 0) return null;
  return {
    kind: DELETE_BATCH_KIND,
    batchId: o['batch_id'],
    ids,
    deletedAt,
    author,
    originPeerId,
    selector: shortString(o['selector'], MAX_SELECTOR_CHARS),
  };
}

/** Every batch operation in a JSONL blob, in file order. Malformed lines are skipped. */
export function parseDeleteOpsJsonl(raw: string): DeleteOp[] {
  const out: DeleteOp[] = [];
  for (const line of raw.split('\n')) {
    // Cheap pre-filter: skip the JSON parse for ordinary memory lines.
    if (!line.includes('-batch"')) continue;
    try {
      const op = parseDeleteOp(JSON.parse(line));
      if (op) out.push(op);
    } catch {
      /* malformed line: skip, never crash */
    }
  }
  return out;
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}

/**
 * Record an operation in the batch tables WITHOUT touching `memories`.
 * Returns the member ids this call added (a `delete-batch` line seen for the
 * first time) and whether it newly marked the batch restored. Idempotent.
 */
function recordOp(db: DatabaseSync, op: DeleteOp): { added: string[]; newlyRestored: boolean } {
  if (op.kind === RESTORE_BATCH_KIND) {
    // A restore can arrive before its batch (out-of-order pull): remember it
    // against a placeholder row so the batch is not applied when it shows up.
    db.prepare(
      `INSERT OR IGNORE INTO delete_batches (batch_id, deleted_at, author, origin_peer_id, selector, restored_at)
       VALUES (?, '', NULL, NULL, NULL, NULL)`,
    ).run(op.batchId);
    const r = db
      .prepare('UPDATE delete_batches SET restored_at = ? WHERE batch_id = ? AND restored_at IS NULL')
      .run(op.ts, op.batchId);
    return { added: [], newlyRestored: Number(r.changes) > 0 };
  }

  db.prepare(
    `INSERT OR IGNORE INTO delete_batches (batch_id, deleted_at, author, origin_peer_id, selector, restored_at)
     VALUES (?, ?, ?, ?, ?, NULL)`,
  ).run(op.batchId, op.deletedAt, op.author, op.originPeerId, op.selector);
  // Fill in a placeholder left by a restore line that arrived first.
  db.prepare(
    `UPDATE delete_batches SET deleted_at = ?, author = ?, origin_peer_id = ?, selector = ?
      WHERE batch_id = ? AND deleted_at = ''`,
  ).run(op.deletedAt, op.author, op.originPeerId, op.selector, op.batchId);

  const insert = db.prepare('INSERT OR IGNORE INTO delete_batch_members (batch_id, id) VALUES (?, ?)');
  const added: string[] = [];
  for (const id of op.ids) {
    if (Number(insert.run(op.batchId, id).changes) > 0) added.push(id);
  }
  return { added, newlyRestored: false };
}

function batchRow(db: DatabaseSync, batchId: string): { deleted_at: string; restored_at: string | null } | undefined {
  return db
    .prepare('SELECT deleted_at, restored_at FROM delete_batches WHERE batch_id = ?')
    .get(batchId) as { deleted_at: string; restored_at: string | null } | undefined;
}

/** Un-hide a batch's members that are still hidden by that batch. Returns rows changed. */
function clearBatchRows(db: DatabaseSync, batchId: string, deletedAt: string): number {
  if (deletedAt === '') return 0;
  const r = db
    .prepare(
      `UPDATE memories SET deleted_at = NULL
        WHERE deleted_at = ?
          AND id IN (SELECT id FROM delete_batch_members WHERE batch_id = ?)`,
    )
    .run(deletedAt, batchId);
  return Number(r.changes);
}

export interface ApplyDeleteOpResult {
  /** Rows hidden by this call. */
  deleted: number;
  /** Rows un-hidden by this call. */
  restored: number;
}

/**
 * Apply one operation to a cortex index: record it, then hide or un-hide the
 * rows it covers. Idempotent, so a line read twice does nothing the second
 * time. Does NOT open a transaction; use {@link applyDeleteOp} unless the
 * caller wraps it together with other writes.
 */
export function applyDeleteOpNoTx(db: DatabaseSync, op: DeleteOp): ApplyDeleteOpResult {
  const { added, newlyRestored } = recordOp(db, op);
  const batch = batchRow(db, op.batchId);
  if (batch === undefined) return { deleted: 0, restored: 0 };

  if (op.kind === RESTORE_BATCH_KIND) {
    return { deleted: 0, restored: newlyRestored ? clearBatchRows(db, op.batchId, batch.deleted_at) : 0 };
  }

  // A batch that has already been restored (its restore line was read first)
  // is recorded but hides nothing.
  if (batch.restored_at !== null || added.length === 0) return { deleted: 0, restored: 0 };
  const r = db
    .prepare(`UPDATE memories SET deleted_at = ? WHERE deleted_at IS NULL AND id IN (${placeholders(added.length)})`)
    .run(batch.deleted_at, ...added);
  return { deleted: Number(r.changes), restored: 0 };
}

/** Transactional {@link applyDeleteOpNoTx}: one line, one transaction. */
export function applyDeleteOp(db: DatabaseSync, op: DeleteOp): ApplyDeleteOpResult {
  db.exec('BEGIN');
  try {
    const r = applyDeleteOpNoTx(db, op);
    db.exec('COMMIT');
    return r;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * The `deleted_at` a row should be inserted with when its id belongs to a
 * batch that is still in force, else null. For a peer that reads a batch line
 * before the entry it names (lines from different peers can interleave).
 */
export function batchDeletedAtFor(db: DatabaseSync, id: string): string | null {
  const row = db
    .prepare(
      `SELECT b.deleted_at AS deleted_at
         FROM delete_batch_members m JOIN delete_batches b ON b.batch_id = m.batch_id
        WHERE m.id = ? AND b.restored_at IS NULL AND b.deleted_at != ''
        ORDER BY b.deleted_at ASC LIMIT 1`,
    )
    .get(id) as { deleted_at: string } | undefined;
  return row?.deleted_at ?? null;
}

/**
 * Rebuild after `think reindex`, which rewrites every row from its original
 * L1 line and so un-hides everything a batch hid. Records each operation
 * found in L1, then brings every known batch's members to the batch's state:
 * hidden while the batch is in force, un-hidden (if still hidden by it) once
 * it is restored. Batches known only locally (written here, not yet in L1)
 * are kept and re-applied too.
 */
export function reapplyDeleteBatches(db: DatabaseSync, opsInL1Order: DeleteOp[]): ApplyDeleteOpResult {
  let deleted = 0;
  let restored = 0;
  db.exec('BEGIN');
  try {
    for (const op of opsInL1Order) recordOp(db, op);
    const batches = db
      .prepare("SELECT batch_id, deleted_at, restored_at FROM delete_batches WHERE deleted_at != '' ORDER BY deleted_at ASC")
      .all() as { batch_id: string; deleted_at: string; restored_at: string | null }[];
    const hide = db.prepare(
      `UPDATE memories SET deleted_at = ?
        WHERE deleted_at IS NULL
          AND id IN (SELECT id FROM delete_batch_members WHERE batch_id = ?)`,
    );
    for (const b of batches) {
      if (b.restored_at === null) deleted += Number(hide.run(b.deleted_at, b.batch_id).changes);
      else restored += clearBatchRows(db, b.batch_id, b.deleted_at);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { deleted, restored };
}

export interface DeleteBatchSummary {
  batch_id: string;
  deleted_at: string;
  author: string | null;
  selector: string | null;
  restored_at: string | null;
  /** Entries the batch names. */
  members: number;
}

/** The most recent batches this peer knows, newest first. */
export function listDeleteBatches(db: DatabaseSync, limit: number): DeleteBatchSummary[] {
  return db
    .prepare(
      `SELECT b.batch_id, b.deleted_at, b.author, b.selector, b.restored_at,
              (SELECT COUNT(*) FROM delete_batch_members m WHERE m.batch_id = b.batch_id) AS members
         FROM delete_batches b
        WHERE b.deleted_at != ''
        ORDER BY b.deleted_at DESC LIMIT ?`,
    )
    .all(limit) as unknown as DeleteBatchSummary[];
}

export interface RestoreOutcome {
  known: boolean;
  alreadyRestored: boolean;
  /** Entries made visible again. */
  restored: number;
  /** Members with no row here because they were erased by `think forget`. */
  forgotten: number;
  /** Members left alone: deleted again since, or not on this machine. */
  unchanged: number;
  members: number;
}

/**
 * Restore a batch on this machine and report what happened to its members.
 * Does NOT open a transaction (the handler enqueues the L1 line in the same
 * one). `known: false` when this peer has no record of the batch.
 */
export function restoreBatchNoTx(db: DatabaseSync, op: RestoreBatchOp): RestoreOutcome {
  const before = batchRow(db, op.batchId);
  const members = (
    db.prepare('SELECT COUNT(*) AS n FROM delete_batch_members WHERE batch_id = ?').get(op.batchId) as { n: number }
  ).n;
  if (before === undefined || before.deleted_at === '') {
    return { known: false, alreadyRestored: false, restored: 0, forgotten: 0, unchanged: 0, members: 0 };
  }
  if (before.restored_at !== null) {
    return { known: true, alreadyRestored: true, restored: 0, forgotten: 0, unchanged: 0, members };
  }
  const forgotten = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM delete_batch_members m
          WHERE m.batch_id = ? AND m.id IN (SELECT id FROM memory_tombstones)`,
      )
      .get(op.batchId) as { n: number }
  ).n;
  const { restored } = applyDeleteOpNoTx(db, op);
  return { known: true, alreadyRestored: false, restored, forgotten, unchanged: members - restored - forgotten, members };
}

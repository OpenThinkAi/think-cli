import type { DatabaseSync } from 'node:sqlite';
import { getCortexDb } from './engrams.js';

/**
 * The tags table (migration v24, think 4.0). A tag is one row: one search
 * attached to one memory. Tags are local only and never leave the machine —
 * nothing here touches `memories`, `l1_outbox`, or any sync state.
 */

export type TagSource = 'live' | 'backfill';

export interface NewTag {
  /** The search text, as given. */
  query: string;
  /** The search text embedded once, as a whole. */
  embedding: Float32Array;
  /** The model that produced `embedding`. */
  embeddingModel: string;
  /** The tagged memory's id. */
  memoryId: string;
  source: TagSource;
  /** ISO-8601; defaults to now. */
  createdAt?: string;
}

/** Write one tag row and return its local id. */
export function insertTag(cortexName: string, tag: NewTag): number {
  const db = getCortexDb(cortexName);
  const bytes = new Uint8Array(tag.embedding.buffer, tag.embedding.byteOffset, tag.embedding.byteLength);
  const result = db.prepare(
    `INSERT INTO tags (query, embedding, embedding_model, memory_id, created_at, source)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    tag.query,
    bytes,
    tag.embeddingModel,
    tag.memoryId,
    tag.createdAt ?? new Date().toISOString(),
    tag.source,
  );
  return Number(result.lastInsertRowid);
}

/** What `upsertTags` did with the tags that were already there. */
export interface UpsertedTags {
  /** Memory ids whose existing tag was updated rather than added. */
  updated: string[];
  /** Memory ids whose existing live tag a backfill write left as it was. */
  kept: string[];
}

/**
 * Write tags into one cortex's index in one transaction (AGT-2843). A memory
 * already tagged under the identical search text keeps its row: the row's
 * time is moved to now (and its embedding refreshed to the current model)
 * instead of a second row being added. Any other tag is a new row.
 *
 * The source decides what happens to a row that is already there (AGT-2866):
 *   - a live tag updates the row whatever wrote it, and marks it live: an
 *     agent judged it in a session, which is the stronger evidence;
 *   - a backfill tag updates only a row the backfill wrote. A live row is
 *     left exactly as it is (time, embedding and source), so the backfill
 *     pass can be run again, or undone by source, without touching live tags.
 */
export function upsertTags(cortexName: string, tags: NewTag[]): UpsertedTags {
  const db = getCortexDb(cortexName);
  const updateToLive = db.prepare(
    `UPDATE tags SET created_at = ?, embedding = ?, embedding_model = ?, source = 'live'
     WHERE memory_id = ? AND query = ?`,
  );
  const updateBackfill = db.prepare(
    `UPDATE tags SET created_at = ?, embedding = ?, embedding_model = ?
     WHERE memory_id = ? AND query = ? AND source = 'backfill'`,
  );
  const hasLive = db.prepare(
    `SELECT 1 FROM tags WHERE memory_id = ? AND query = ? AND source = 'live' LIMIT 1`,
  );
  const updated: string[] = [];
  const kept: string[] = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const tag of tags) {
      const at = tag.createdAt ?? new Date().toISOString();
      const bytes = new Uint8Array(tag.embedding.buffer, tag.embedding.byteOffset, tag.embedding.byteLength);
      if (tag.source === 'backfill' && hasLive.get(tag.memoryId, tag.query) !== undefined) {
        kept.push(tag.memoryId);
        continue;
      }
      const update = tag.source === 'backfill' ? updateBackfill : updateToLive;
      const changed = Number(update.run(at, bytes, tag.embeddingModel, tag.memoryId, tag.query).changes);
      if (changed > 0) {
        updated.push(tag.memoryId);
      } else {
        insertTag(cortexName, { ...tag, createdAt: at });
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
  return { updated, kept };
}

/**
 * Delete every tag that points at one of `memoryIds` (AGT-2846, D-30). Called
 * when a memory is forgotten — locally or by a tombstone pulled from a peer —
 * so a removed memory's search text does not outlive it. Takes the caller's
 * handle and opens no transaction: it runs inside the forget's own step.
 * A soft delete never calls this; the tags stay for when the memory returns.
 * Returns the number of tag rows removed.
 */
export function deleteTagsForMemoriesNoTx(db: DatabaseSync, memoryIds: string[]): number {
  if (memoryIds.length === 0) return 0;
  const ph = memoryIds.map(() => '?').join(', ');
  return Number(db.prepare(`DELETE FROM tags WHERE memory_id IN (${ph})`).run(...memoryIds).changes);
}

/** Narrows which tags `removeTags` deletes (AGT-2844). Unset fields match every tag. */
export interface TagFilter {
  /** Only tags whose search text is exactly this. */
  query?: string;
  /** Only tags from this source. */
  source?: TagSource;
}

/**
 * Delete tags from one cortex's index in one transaction (AGT-2844,
 * `think untag`). `memoryIds` limits removal to those memories; `'all'`
 * covers every tag in the cortex. `filter` narrows either further.
 * Touches only the tags table: memories are never changed.
 * Returns how many tags were removed.
 */
export function removeTags(cortexName: string, memoryIds: string[] | 'all', filter: TagFilter = {}): number {
  if (memoryIds !== 'all' && memoryIds.length === 0) return 0;
  const db = getCortexDb(cortexName);
  const where: string[] = [];
  const args: string[] = [];
  if (filter.query !== undefined) {
    where.push('query = ?');
    args.push(filter.query);
  }
  if (filter.source !== undefined) {
    where.push('source = ?');
    args.push(filter.source);
  }
  const clause = (extra: string[]) => {
    const all = [...where, ...extra];
    return all.length > 0 ? ` WHERE ${all.join(' AND ')}` : '';
  };

  let removed = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (memoryIds === 'all') {
      removed = Number(db.prepare(`DELETE FROM tags${clause([])}`).run(...args).changes);
    } else {
      const del = db.prepare(`DELETE FROM tags${clause(['memory_id = ?'])}`);
      for (const id of new Set(memoryIds)) {
        removed += Number(del.run(...args, id).changes);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
  return removed;
}

export interface StoredTag {
  /** The search text the tag was written under. */
  query: string;
  /** The search text's embedding. */
  embedding: Float32Array;
  /** The tagged memory's id. The memory may since have been deleted. */
  memoryId: string;
}

/**
 * Every tag in one cortex's index whose search text was embedded with
 * `embeddingModel` (AGT-2845, `think about`). Tags embedded with any other
 * model are left out: vectors from two models cannot be compared, so such a
 * tag can match nothing until its memory is tagged again (which re-embeds it).
 *
 * This is a whole-table read. Tags are written a few at a time by an agent's
 * judgment, so the table stays small next to the memories it points at.
 */
export function listTags(cortexName: string, embeddingModel: string): StoredTag[] {
  const db = getCortexDb(cortexName);
  const rows = db.prepare(
    `SELECT query, embedding, memory_id FROM tags WHERE embedding_model = ? ORDER BY id`,
  ).all(embeddingModel) as { query: string; embedding: Uint8Array; memory_id: string }[];
  return rows.map((row) => ({
    query: row.query,
    // Copy: node:sqlite's buffer may not be aligned for a Float32Array view.
    embedding: new Float32Array(row.embedding.slice().buffer, 0, Math.floor(row.embedding.byteLength / 4)),
    memoryId: row.memory_id,
  }));
}

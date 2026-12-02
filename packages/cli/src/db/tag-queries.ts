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

export interface TagWriteResult {
  /** Tags written as new rows. */
  inserted: number;
  /** Tags that already existed under the identical search text; only their time (and embedding) changed. */
  updated: number;
  /** Memory ids whose existing tag was updated rather than added. */
  updatedMemoryIds: string[];
}

/**
 * Write tags into one cortex's index in one transaction (AGT-2843). A memory
 * already tagged under the identical search text keeps its row: the row's
 * time is moved to now (and its embedding refreshed to the current model)
 * instead of a second row being added. Any other tag is a new row.
 */
export function upsertTags(cortexName: string, tags: NewTag[]): TagWriteResult {
  const db = getCortexDb(cortexName);
  const update = db.prepare(
    `UPDATE tags SET created_at = ?, embedding = ?, embedding_model = ?
     WHERE memory_id = ? AND query = ?`,
  );
  const result: TagWriteResult = { inserted: 0, updated: 0, updatedMemoryIds: [] };
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const tag of tags) {
      const at = tag.createdAt ?? new Date().toISOString();
      const bytes = new Uint8Array(tag.embedding.buffer, tag.embedding.byteOffset, tag.embedding.byteLength);
      const changed = Number(update.run(at, bytes, tag.embeddingModel, tag.memoryId, tag.query).changes);
      if (changed > 0) {
        result.updated += 1;
        result.updatedMemoryIds.push(tag.memoryId);
      } else {
        insertTag(cortexName, { ...tag, createdAt: at });
        result.inserted += 1;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
  return result;
}

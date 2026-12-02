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

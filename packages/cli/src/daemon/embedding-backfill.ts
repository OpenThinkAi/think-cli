/**
 * Re-embed live memories that have no embedding — AGT-2856 (think 4.0, D-28/D-39).
 *
 * Until 4.0 the embedding-prune loop cleared the embedding of every entry
 * hidden (superseded) for more than 14 days. Upgrading to 4.0 reverts every
 * hide (migration v25 in `db/engrams.ts`), but an entry without an embedding is
 * invisible to vector search, so reverting the hide alone would not bring it
 * back. This pass embeds each live (not tombstoned) memory whose embedding is
 * NULL, so it appears in search again.
 *
 * It runs in the daemon's background after start, once per cortex, and asks
 * the user nothing. It is written to be interrupted and run again:
 *   - each row is written on its own, guarded by `embedding IS NULL AND
 *     deleted_at IS NULL`, so a daemon stop mid-pass loses at most the row in
 *     flight and the next start carries on from what is still missing;
 *   - a row that gained an embedding meanwhile (a reindex) or was deleted is
 *     left alone;
 *   - no memory row is created or deleted, and `sync_version` is not touched:
 *     embeddings are local index state and never synced.
 * When nothing is missing it is one cheap query, so
 * it is safe to run on every daemon start; it also heals any other live row
 * that somehow lacks an embedding.
 *
 * A cortex being reindexed for an embedding-model change is skipped: the
 * reindex rebuilds every embedding itself.
 */

import embed, { EMBEDDING_MODEL_NAME } from '../lib/embed.js';
import { listKnownCortexes } from '../db/engrams.js';
import { listMemoriesMissingEmbedding, setMissingEmbedding } from '../db/memory-queries.js';
import { sanitizeForLog } from '../lib/sanitize.js';
import { reindexingCortexes } from './embed-model-check.js';
import { daemonLog } from './log.js';

/** Rows read per page. */
const PAGE_SIZE = 100;

/**
 * Give up on a cortex after this many failed embeds in a row: the model is
 * most likely unavailable, and the next daemon start tries again.
 */
const MAX_CONSECUTIVE_FAILURES = 5;

export interface EmbedMissingResult {
  /** Rows given an embedding by this pass. */
  embedded: number;
  /** Rows whose embed failed (left as they were). */
  failed: number;
  /** True when the pass stopped before reaching the end (stop requested or too many failures). */
  stoppedEarly: boolean;
}

export interface EmbedMissingOptions {
  /** Checked between rows; return true to stop (daemon shutdown). */
  shouldStop?: () => boolean;
  /** Test seam: replaces the real embedding model. */
  embedFn?: (text: string) => Promise<Float32Array>;
}

/**
 * Embed every live memory in `cortex` that has no embedding. See the module
 * comment for the safety properties.
 */
export async function embedMissingEmbeddings(
  cortex: string,
  opts: EmbedMissingOptions = {},
): Promise<EmbedMissingResult> {
  const embedFn = opts.embedFn ?? embed;
  const shouldStop = opts.shouldStop ?? (() => false);
  const result: EmbedMissingResult = { embedded: 0, failed: 0, stoppedEarly: false };
  let afterRowid = 0;
  let consecutiveFailures = 0;

  for (;;) {
    const page = listMemoriesMissingEmbedding(cortex, afterRowid, PAGE_SIZE);
    if (page.length === 0) return result;
    for (const row of page) {
      if (shouldStop() || reindexingCortexes.has(cortex)) {
        result.stoppedEarly = true;
        return result;
      }
      afterRowid = row.rowid;
      let vec: Float32Array;
      try {
        vec = await embedFn(row.content);
      } catch (err: unknown) {
        result.failed++;
        consecutiveFailures++;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          daemonLog(
            'embedding-backfill',
            `cortex '${sanitizeForLog(cortex)}': stopping after ${consecutiveFailures} failed embeds in a row ` +
            `(${msg(err)}); the next daemon start tries again`,
          );
          result.stoppedEarly = true;
          return result;
        }
        continue;
      }
      consecutiveFailures = 0;
      const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
      if (setMissingEmbedding(cortex, row.rowid, bytes, EMBEDDING_MODEL_NAME)) result.embedded++;
    }
  }
}

export interface EmbeddingBackfillHandle {
  /** Ask the pass to stop at the next row. */
  stop(): void;
  /** Settles when the pass has finished or stopped. Never rejects. */
  done: Promise<void>;
}

/**
 * Run {@link embedMissingEmbeddings} over every known cortex, `first` (the
 * active cortex) first, after `after` settles (the startup embedding-model
 * check, so the two never work on one cortex at once). Failures are logged and
 * never crash the daemon.
 */
export function startEmbeddingBackfill(
  after: Promise<unknown>,
  first: string | null,
  opts: { embedFn?: (text: string) => Promise<Float32Array>; listCortexes?: () => string[] } = {},
): EmbeddingBackfillHandle {
  let stopped = false;
  const shouldStop = () => stopped;

  const run = async (): Promise<void> => {
    await after.catch(() => {});
    let cortexes: string[];
    try {
      cortexes = (opts.listCortexes ?? listKnownCortexes)();
    } catch (err: unknown) {
      daemonLog('embedding-backfill', `could not list cortexes: ${msg(err)}`);
      return;
    }
    if (first && !cortexes.includes(first)) cortexes = [first, ...cortexes];
    else if (first) cortexes = [first, ...cortexes.filter((c) => c !== first)];

    for (const cortex of cortexes) {
      if (stopped) return;
      if (reindexingCortexes.has(cortex)) continue;
      try {
        const r = await embedMissingEmbeddings(cortex, { shouldStop, embedFn: opts.embedFn });
        if (r.embedded > 0 || r.failed > 0) {
          daemonLog(
            'embedding-backfill',
            `cortex '${sanitizeForLog(cortex)}': embedded ${r.embedded} memor${r.embedded === 1 ? 'y' : 'ies'} ` +
            `that had no embedding${r.failed > 0 ? `, ${r.failed} failed` : ''}`,
          );
        }
      } catch (err: unknown) {
        daemonLog('embedding-backfill', `cortex '${sanitizeForLog(cortex)}': failed: ${msg(err)}`);
      }
    }
  };

  const done = run().catch((err: unknown) => {
    daemonLog('embedding-backfill', `unexpected error: ${msg(err)}`);
  });
  return { stop: () => { stopped = true; }, done };
}

function msg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/[\r\n]/g, ' ');
}

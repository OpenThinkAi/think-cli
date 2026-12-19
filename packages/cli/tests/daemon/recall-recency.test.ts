/**
 * Recency in recall's ranking (D-26): relative to the other candidates for the
 * same search, pooled across cortexes. The newest candidate keeps its score,
 * the oldest loses `recall.recencyDecay`, and the rest lose a share by their
 * place in date order.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';
import { handleRecall, rankCandidates, type RecallEntry } from '../../src/daemon/recall.js';
import { saveConfig, getConfig } from '../../src/lib/config.js';
import * as embedModule from '../../src/lib/embed.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DIM = 8;

/** Return a unit vector with 1.0 at `pos % DIM` and 0 elsewhere. */
function axis(pos: number): Float32Array {
  const v = new Float32Array(DIM);
  v[pos % DIM] = 1.0;
  return v;
}

/**
 * Return a vector with `highVal` at pos 0 and `lowVal` at pos 1, normalised
 * to unit length. Used to synthesise "moderately similar" vectors.
 */
function mixed(highVal: number, lowVal: number): Float32Array {
  const v = new Float32Array(DIM);
  v[0] = highVal;
  v[1] = lowVal;
  const norm = Math.sqrt(highVal * highVal + lowVal * lowVal);
  for (let i = 0; i < DIM; i++) v[i] /= norm;
  return v;
}

function toBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

const CORTEX = 'recency-test';

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('handleRecall — relative recency (D-26)', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-recency-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  /**
   * Insert an entry dated `ts` whose cosine to axis(0) is `cos`. `seq` is its
   * activity_seq, which no longer affects ranking; one test sets it to show so.
   */
  function insertAt(cortex: string, cos: number, ts: string, content: string, seq = 1): string {
    const row = insertMemory(cortex, { ts, author: 'test', content });
    getCortexDb(cortex)
      .prepare('UPDATE memories SET embedding = ?, activity_seq = ? WHERE id = ?')
      .run(toBlob(mixed(cos, Math.sqrt(1 - cos * cos))), seq, row.id);
    return row.id;
  }

  it('a recent entry comes before an about equally similar older one', async () => {
    const older = insertAt(CORTEX, 0.72, '2026-01-01T00:00:00Z', 'older');
    const newer = insertAt(CORTEX, 0.70, '2026-05-01T00:00:00Z', 'newer');
    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));

    const results = await handleRecall({ cortex: CORTEX, query: 'test' });
    expect(results.map((r) => r.id)).toEqual([newer, older]);
  });

  it('a clearly closer match stays first however many entries were written since', async () => {
    const close = insertAt(CORTEX, 0.85, '2026-01-01T00:00:00Z', 'close', 1);
    for (let i = 0; i < 60; i++) {
      insertAt(CORTEX, 0.65, `2026-02-01T00:00:${String(i).padStart(2, '0')}Z`, `later ${i}`, i + 2);
    }
    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));

    const results = await handleRecall({ cortex: CORTEX, query: 'test', limit: 8 });
    expect(results[0].id).toBe(close);
  });

  it('elapsed time does not matter, only the order: the same entries a year apart score the same', async () => {
    insertAt('near', 0.7, '2026-05-01T00:00:00Z', 'a');
    insertAt('near', 0.7, '2026-05-02T00:00:00Z', 'b');
    insertAt('far', 0.7, '2024-05-01T00:00:00Z', 'a');
    insertAt('far', 0.7, '2026-05-02T00:00:00Z', 'b');
    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));

    const near = await handleRecall({ cortex: 'near', query: 'test' });
    const far = await handleRecall({ cortex: 'far', query: 'test' });
    expect(far.map((r) => r.score)).toEqual(near.map((r) => r.score));
  });

  it('recencyDecay 0 ranks by similarity alone', async () => {
    saveConfig({ ...getConfig(), recall: { recencyDecay: 0 } });
    const older = insertAt(CORTEX, 0.72, '2026-01-01T00:00:00Z', 'older');
    const newer = insertAt(CORTEX, 0.70, '2026-05-01T00:00:00Z', 'newer');
    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));

    const results = await handleRecall({ cortex: CORTEX, query: 'test' });
    expect(results.map((r) => r.id)).toEqual([older, newer]);
    for (const r of results) expect(r.score).toBe(r.similarity);
  });

  // The pool is merged before recency is applied, so a cortex nobody writes to
  // gets no head start from its last note being the newest one it has.
  describe('rankCandidates across cortexes', () => {
    const entry = (id: string, cortex: string, score: number, ts: string): RecallEntry =>
      ({ id, cortex, score, similarity: score, ts }) as RecallEntry;

    it("a dormant cortex's last note does not outrank a closer, newer match from a busy one", () => {
      const ranked = rankCandidates(
        [
          entry('dormant-last', 'dormant', 0.62, '2025-01-01T00:00:00Z'),
          entry('busy-1', 'busy', 0.70, '2026-05-01T00:00:00Z'),
          entry('busy-2', 'busy', 0.68, '2026-05-02T00:00:00Z'),
        ],
        0.05,
        3,
      );
      expect(ranked.map((r) => r.id)).toEqual(['busy-2', 'busy-1', 'dormant-last']);
    });

    it('an entry too far down by similarity is not a candidate, however new', () => {
      const close = Array.from({ length: 5 }, (_, i) => entry(`close-${i}`, 'a', 0.70, '2025-01-01T00:00:00Z'));
      const ranked = rankCandidates([entry('new-but-far', 'b', 0.69, '2026-01-01T00:00:00Z'), ...close], 0.5, 1);
      expect(ranked.map((r) => r.id)).toEqual(['close-0']);
    });

    it('entries with the same date, or an unreadable one, are handled', () => {
      const same = rankCandidates([entry('a', 'x', 0.7, 'bad'), entry('b', 'x', 0.65, 'bad')], 0.05, 5);
      expect(same.map((r) => r.score)).toEqual([0.7, 0.65]);
      const mixedDates = rankCandidates([entry('a', 'x', 0.7, 'bad'), entry('b', 'x', 0.69, '2026-01-01T00:00:00Z')], 0.05, 5);
      expect(mixedDates.map((r) => r.id)).toEqual(['b', 'a']);
    });
  });

  // ── score field is present on every result ───────────────────────────────

  it('every RecallEntry has a numeric score field', async () => {
    const db = getCortexDb(CORTEX);
    for (let i = 0; i < 5; i++) {
      const row = insertMemory(CORTEX, {
        ts: new Date().toISOString(),
        author: 'test',
        content: `entry ${i}`,
      });
      db.prepare('UPDATE memories SET embedding = ?, activity_seq = ? WHERE id = ?')
        .run(toBlob(axis(i)), i + 1, row.id);
    }

    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));
    const results = await handleRecall({ cortex: CORTEX, query: 'test', limit: 5 });

    expect(results.length).toBeGreaterThan(0);
    for (const r of results) {
      expect(typeof r.score).toBe('number');
      expect(Number.isFinite(r.score)).toBe(true);
    }
  });

  // ── score ≤ similarity (recency can only discount, not amplify) ──────────

  it('score is always ≤ similarity (recency only ever takes away)', async () => {
    const db = getCortexDb(CORTEX);
    for (let i = 0; i < 5; i++) {
      const row = insertMemory(CORTEX, {
        ts: new Date().toISOString(),
        author: 'test',
        content: `entry ${i}`,
      });
      db.prepare('UPDATE memories SET embedding = ?, activity_seq = ? WHERE id = ?')
        .run(toBlob(axis(i)), i + 1, row.id);
    }

    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));
    const results = await handleRecall({ cortex: CORTEX, query: 'test', limit: 5 });

    for (const r of results) {
      // For positive cosine similarities, score ≤ similarity.
      // (For negative cosines the bound reverses but we don't test that edge.)
      if (r.similarity >= 0) {
        expect(r.score).toBeLessThanOrEqual(r.similarity + 1e-9);
      }
    }
  });

  // ── AC1: recency monotonic for negative-cosine entries (AGT-477) ────────

  it('AC1 (AGT-477): newer negative-cosine entry scores higher than older one with equal similarity', async () => {
    // Two entries with equal negative cosine against the query — the newer one
    // (higher activity_seq) must score strictly higher (less negative) than the
    // older one. The relevance floor is disabled so negative-cosine entries
    // are not filtered before the monotonicity check.
    const db = getCortexDb(CORTEX);

    // Disable the relevance floor so negative-cosine entries surface.
    saveConfig({ ...getConfig(), recall: { relevanceFloor: -2 } });

    // Query: axis(0) = [1, 0, ...]
    // Use a vector with -1 at pos 0: cosine with axis(0) = -1.
    const negVec = new Float32Array(DIM);
    negVec[0] = -1.0;

    // Older entry: low activity_seq → larger seqDistance → more discounted
    const olderRow = insertMemory(CORTEX, {
      ts: '2020-01-01T00:00:00Z',
      author: 'test',
      content: 'older negative-cosine entry',
    });
    db.prepare('UPDATE memories SET embedding = ?, activity_seq = ? WHERE id = ?')
      .run(toBlob(negVec), 1, olderRow.id);

    // Newer entry: high activity_seq (max)
    const newerRow = insertMemory(CORTEX, {
      ts: '2026-01-01T00:00:00Z',
      author: 'test',
      content: 'newer negative-cosine entry',
    });
    db.prepare('UPDATE memories SET embedding = ?, activity_seq = ? WHERE id = ?')
      .run(toBlob(negVec), 100, newerRow.id);

    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));
    const results = await handleRecall({ cortex: CORTEX, query: 'test', limit: 10 });

    const olderEntry = results.find((r) => r.id === olderRow.id);
    const newerEntry = results.find((r) => r.id === newerRow.id);
    expect(olderEntry).toBeDefined();
    expect(newerEntry).toBeDefined();

    // Both have negative similarity; newer must rank higher (larger = less negative score)
    expect(newerEntry!.score).toBeGreaterThan(olderEntry!.score);
    // Both scores should be negative
    expect(newerEntry!.score).toBeLessThan(0);
    expect(olderEntry!.score).toBeLessThan(0);
  });

  // ── AC4 regression: positive-cosine recency is unaffected (AGT-477) ──────

  it('AC4 (AGT-477): positive-cosine recency ordering is preserved (newer scores higher)', async () => {
    const db = getCortexDb(CORTEX);

    const posVec = axis(0); // cosine = 1.0 with axis(0) query

    const olderRow = insertMemory(CORTEX, {
      ts: '2020-01-01T00:00:00Z',
      author: 'test',
      content: 'older positive-cosine entry',
    });
    db.prepare('UPDATE memories SET embedding = ?, activity_seq = ? WHERE id = ?')
      .run(toBlob(posVec), 1, olderRow.id);

    const newerRow = insertMemory(CORTEX, {
      ts: '2026-01-01T00:00:00Z',
      author: 'test',
      content: 'newer positive-cosine entry',
    });
    db.prepare('UPDATE memories SET embedding = ?, activity_seq = ? WHERE id = ?')
      .run(toBlob(posVec), 100, newerRow.id);

    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));
    const results = await handleRecall({ cortex: CORTEX, query: 'test', limit: 10 });

    const olderEntry = results.find((r) => r.id === olderRow.id);
    const newerEntry = results.find((r) => r.id === newerRow.id);
    expect(olderEntry).toBeDefined();
    expect(newerEntry).toBeDefined();

    // Newer positive-cosine entry must score higher (recency intact)
    expect(newerEntry!.score).toBeGreaterThan(olderEntry!.score);
    expect(newerEntry!.score).toBeGreaterThan(0);
    expect(olderEntry!.score).toBeGreaterThan(0);
  });
});

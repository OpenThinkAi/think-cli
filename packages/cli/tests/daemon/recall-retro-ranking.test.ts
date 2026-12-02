/**
 * AGT-2862 (think 4.0, D-32): recall ranks a retro like any memory.
 *
 * Before 4.0 recall folded curator state into the score (+qualityBoost for a
 * promoted retro, −qualityPenalty for a relegated one) and recorded every
 * retro it returned: a usage.db row plus a bump of the retro's
 * last_recalled_at / recalled_count. Retros are retired, so:
 *   - AC1: a retro's curator statistics change nothing in its score or rank;
 *   - AC2: recall records no retro statistics (no usage.db, no retros-table
 *     write);
 *   - the retired `recall.qualityBoost` / `recall.qualityPenalty` settings
 *     are ignored, even when invalid.
 *
 * Fixtures: hand-built embedding vectors (cosToAxis0 gives an exact cosine to
 * the query axis) and equal activity_seq, so the score is exactly the cosine.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';
import { insertRetro } from '../../src/db/retro-queries.js';
import { handleRecall } from '../../src/daemon/recall.js';
import { saveConfig, getConfig } from '../../src/lib/config.js';
import * as embedModule from '../../src/lib/embed.js';

const DIM = 8;

function axis(pos: number): Float32Array {
  const v = new Float32Array(DIM);
  v[pos % DIM] = 1.0;
  return v;
}

function cosToAxis0(cos: number): Float32Array {
  const v = new Float32Array(DIM);
  v[0] = cos;
  v[1] = Math.sqrt(Math.max(0, 1 - cos * cos));
  return v;
}

function toBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

const CORTEX = 'retro-rank-test';

describe('handleRecall — no retro-specific ranking (AGT-2862)', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-retro-rank-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
    saveConfig({ ...getConfig(), recall: { relevanceFloor: -1 } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  /** A memory row, optionally with a 3.x curator `retros` row sharing its id. */
  function insertFixture(
    cos: number,
    content: string,
    opts: { kind?: string; curator?: { promoted: 0 | 1; recalledCount?: number } } = {},
  ): string {
    const db = getCortexDb(CORTEX);
    const mem = insertMemory(CORTEX, { ts: '2026-05-01T00:00:00Z', author: 'test', content });
    db.prepare('UPDATE memories SET embedding = ?, activity_seq = ?, kind = ? WHERE id = ?')
      .run(toBlob(cosToAxis0(cos)), 5, opts.kind ?? 'memory', mem.id);
    if (opts.curator) {
      insertRetro(CORTEX, { id: mem.id, content, promoted: opts.curator.promoted });
      if (opts.curator.recalledCount !== undefined) {
        db.prepare('UPDATE retros SET recalled_count = ? WHERE id = ?').run(opts.curator.recalledCount, mem.id);
      }
    }
    return mem.id;
  }

  function scoreOf(results: { id: string; score: number }[], id: string): number {
    const hit = results.find((r) => r.id === id);
    expect(hit).toBeDefined();
    return hit!.score;
  }

  it('AC1: promoted and relegated curator state change nothing in the score', async () => {
    const promoted = insertFixture(0.7, 'promoted lesson', { curator: { promoted: 1 } });
    const relegated = insertFixture(0.7, 'relegated lesson', { curator: { promoted: 0, recalledCount: 4 } });
    const retroRow = insertFixture(0.7, 'a 3.x retro row', { kind: 'retro' });
    const plain = insertFixture(0.7, 'plain memory');

    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));
    const results = await handleRecall({ cortex: CORTEX, query: 'q', limit: 50 });

    const base = scoreOf(results, plain);
    expect(base).toBeCloseTo(0.7, 5);
    expect(scoreOf(results, promoted)).toBeCloseTo(base, 10);
    expect(scoreOf(results, relegated)).toBeCloseTo(base, 10);
    expect(scoreOf(results, retroRow)).toBeCloseTo(base, 10);
  });

  it('AC1: a weaker promoted retro never outranks a stronger plain memory', async () => {
    const weakPromoted = insertFixture(0.6, 'weak promoted', { curator: { promoted: 1 } });
    const strong = insertFixture(0.65, 'strong plain');

    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));
    const results = await handleRecall({ cortex: CORTEX, query: 'q', limit: 50 });

    expect(results.findIndex((r) => r.id === strong)).toBeLessThan(results.findIndex((r) => r.id === weakPromoted));
  });

  it('ignores the retired recall.qualityBoost / qualityPenalty settings, even invalid ones', async () => {
    saveConfig({ ...getConfig(), recall: { relevanceFloor: -1, qualityBoost: -0.5, qualityPenalty: 'x' as unknown as number } });
    const promoted = insertFixture(0.6, 'promoted', { curator: { promoted: 1 } });
    const plain = insertFixture(0.6, 'plain');

    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));
    const results = await handleRecall({ cortex: CORTEX, query: 'q', limit: 50 });

    expect(scoreOf(results, promoted)).toBeCloseTo(scoreOf(results, plain), 10);
  });

  it('AC2: recall records no retro statistics', async () => {
    const id = insertFixture(0.8, 'a 3.x retro', { kind: 'retro', curator: { promoted: 1 } });
    const db = getCortexDb(CORTEX);
    const before = db.prepare('SELECT recalled_count, last_recalled_at FROM retros WHERE id = ?').get(id);

    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));
    const results = await handleRecall({ cortex: CORTEX, query: 'q', session_id: 'sess-1', source: 'mcp' });
    expect(results.some((r) => r.id === id)).toBe(true);

    expect(db.prepare('SELECT recalled_count, last_recalled_at FROM retros WHERE id = ?').get(id)).toEqual(before);
    expect(existsSync(join(tmpHome, 'usage.db'))).toBe(false);
  });
});

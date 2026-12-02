/**
 * think 4.0 (AGT-2855, D-1/D-29/D-44): recall hides nothing.
 *
 * Until 4.0 recall dropped entries marked superseded (AGT-305) and raw
 * memories folded into a compaction (compaction_links). Both are now returned
 * next to the entry that replaced them, with or without --full, and the
 * retired `includeSuperseded` param changes nothing. Ranking (cosine x
 * recency) is the same as for the same rows with no supersession or
 * compaction state.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';
import { handleRecall } from '../../src/daemon/recall.js';
import * as embedModule from '../../src/lib/embed.js';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

const DIM = 3;

function axis(pos: number): Float32Array {
  const v = new Float32Array(DIM);
  v[pos % DIM] = 1.0;
  return v;
}

function toBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer);
}

const CORTEX = 'recall-no-hiding-test';

describe('handleRecall — nothing is hidden (AGT-2855)', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-agt2855-'));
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

  function seed(content: string, ts: string, vec: Float32Array, kind = 'memory'): string {
    const db = getCortexDb(CORTEX);
    const e = insertMemory(CORTEX, { ts, author: 'test', content });
    db.prepare('UPDATE memories SET embedding = ?, kind = ? WHERE id = ?').run(toBlob(vec), kind, e.id);
    return e.id;
  }

  function supersede(oldId: string, newId: string): void {
    getCortexDb(CORTEX)
      .prepare("UPDATE memories SET superseded_at = '2026-05-01T00:00:00.000Z', superseded_by = ? WHERE id = ?")
      .run(newId, oldId);
  }

  function compact(rawId: string, compactedId: string): void {
    getCortexDb(CORTEX)
      .prepare('INSERT INTO compaction_links (raw_id, compacted_id) VALUES (?, ?)')
      .run(rawId, compactedId);
  }

  it('returns a superseded memory and the memory that superseded it', async () => {
    const oldId = seed('outdated observation about the build system', '2026-01-01T00:00:00.000Z', axis(0));
    const newId = seed('updated observation about the build system', '2026-05-01T00:00:00.000Z', axis(0));
    supersede(oldId, newId);
    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));

    const results = await handleRecall({ cortex: CORTEX, query: 'build system' });

    const ids = results.map(r => r.id);
    expect(ids).toContain(oldId);
    expect(ids).toContain(newId);
    // Still marked, so a reader can tell the replaced entry from the current one.
    expect(results.find(r => r.id === oldId)?.superseded_by).toBe(newId);
    expect(results.find(r => r.id === newId)?.superseded_by).toBeNull();
  });

  it('returns a raw memory folded into a compaction and the compacted rewrite', async () => {
    const rawId = seed('raw memory observation', '2026-01-15T00:00:00.000Z', axis(1));
    const compactedId = seed('compacted memory: raw memory observation (folded)', '2026-01-15T00:01:00.000Z', axis(1));
    compact(rawId, compactedId);
    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(1));

    for (const params of [{}, { kind: 'memory' }]) {
      const results = await handleRecall({ cortex: CORTEX, query: 'raw memory', ...params });
      const ids = results.map(r => r.id);
      expect(ids).toContain(rawId);
      expect(ids).toContain(compactedId);
      expect(results.find(r => r.id === compactedId)?.compacted_from).toEqual([rawId]);
    }
  });

  it('returns a retro listed in compaction_links', async () => {
    const retroId = seed('retro wisdom about architecture', '2026-02-01T00:00:00.000Z', axis(2), 'retro');
    compact(retroId, 'fake-compacted-id');
    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(2));

    const results = await handleRecall({ cortex: CORTEX, query: 'architecture' });

    expect(results.map(r => r.id)).toContain(retroId);
  });

  it('ignores the retired includeSuperseded and full params: same entries either way', async () => {
    const oldId = seed('legacy deployment approach', '2026-01-01T00:00:00.000Z', axis(0));
    const newId = seed('modern deployment approach', '2026-05-01T00:00:00.000Z', axis(0));
    const rawId = seed('raw deployment note', '2026-03-01T00:00:00.000Z', axis(0));
    supersede(oldId, newId);
    compact(rawId, newId);
    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));

    const plain = await handleRecall({ cortex: CORTEX, query: 'deployment' });
    const withFlag = await handleRecall({ cortex: CORTEX, query: 'deployment', includeSuperseded: true });
    const withFull = await handleRecall({ cortex: CORTEX, query: 'deployment', full: true });

    expect(plain.map(r => r.id).sort()).toEqual([oldId, newId, rawId].sort());
    expect(withFlag.map(r => r.id)).toEqual(plain.map(r => r.id));
    expect(withFull.map(r => r.id)).toEqual(plain.map(r => r.id));
  });

  it('ranks by similarity and recency exactly as it does for the same rows with nothing superseded or compacted', async () => {
    // Close match, old; weaker match, new; a third in between. The superseded
    // and compacted ones are given the strongest similarity, so a leftover
    // filter or penalty would show up as a changed order.
    const close = new Float32Array([1, 0.05, 0]);
    const mid = new Float32Array([1, 0.4, 0]);
    const far = new Float32Array([1, 1, 0]);
    const oldId = seed('old close match', '2026-01-01T00:00:00.000Z', close);
    const newId = seed('new weaker match', '2026-05-01T00:00:00.000Z', far);
    const rawId = seed('raw middle match', '2026-03-01T00:00:00.000Z', mid);
    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));

    const before = await handleRecall({ cortex: CORTEX, query: 'match' });

    supersede(oldId, newId);
    compact(rawId, newId);
    const after = await handleRecall({ cortex: CORTEX, query: 'match' });

    expect(before).toHaveLength(3);
    expect(after.map(r => r.id)).toEqual(before.map(r => r.id));
    expect(after.map(r => r.score)).toEqual(before.map(r => r.score));
  });
});

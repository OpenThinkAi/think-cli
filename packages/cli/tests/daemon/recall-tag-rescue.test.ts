/**
 * Recall can bring back a tagged memory whatever its similarity
 * (config.recall.tagRescue).
 *
 * With it on, a memory tagged under a search close to the current one is
 * fetched and kept as a memory holding the exact words is, then ranked by
 * score with the rest. Off by default.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';
import { handleRecall } from '../../src/daemon/recall.js';
import { saveConfig, getConfig } from '../../src/lib/config.js';
import * as tagQueries from '../../src/db/tag-queries.js';
import * as embedModule from '../../src/lib/embed.js';

const DIM = 8;
const CORTEX = 'tag-rescue-test';

/** A unit vector whose cosine with axis 0 is `cos`. */
function cosToAxis0(cos: number): Float32Array {
  const v = new Float32Array(DIM);
  v[0] = cos;
  v[1] = Math.sqrt(Math.max(0, 1 - cos * cos));
  return v;
}
const QUERY = cosToAxis0(1);
const toBlob = (vec: Float32Array): Uint8Array => new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);

describe('handleRecall: recall.tagRescue', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  function configure(recall: Record<string, unknown>, about?: Record<string, unknown>): void {
    saveConfig({ ...getConfig(), recall: { relevanceFloor: 0.6, recencyDecay: 0, ...recall }, ...(about ? { about } : {}) });
  }

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-tag-rescue-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
    vi.spyOn(embedModule, 'default').mockResolvedValue(QUERY);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  /** A memory whose cosine with the query is `cos`. */
  function memory(cos: number, content: string): string {
    const mem = insertMemory(CORTEX, { ts: '2026-05-01T00:00:00Z', author: 'test', content });
    getCortexDb(CORTEX).prepare('UPDATE memories SET embedding = ? WHERE id = ?').run(toBlob(cosToAxis0(cos)), mem.id);
    return mem.id;
  }

  /** Tag `memoryId` under a search whose cosine with the query is `cos`. */
  function tag(memoryId: string, search: string, cos: number, model = embedModule.EMBEDDING_MODEL_NAME): void {
    tagQueries.insertTag(CORTEX, { query: search, embedding: cosToAxis0(cos), embeddingModel: model, memoryId, source: 'live' });
  }

  async function recall(params: Record<string, unknown> = {}): Promise<{ id: string; score: number; similarity: number }[]> {
    return await handleRecall({ cortex: CORTEX, query: 'q', limit: 50, ...params }) as { id: string; score: number; similarity: number }[];
  }
  const ids = (results: { id: string }[]): string[] => results.map((r) => r.id);

  it('is off by default: a tagged memory below the floor is not returned, and tags are not read', async () => {
    configure({});
    const below = memory(0.5, 'below');
    const above = memory(0.7, 'above');
    tag(below, 'a similar search', 0.9);
    const listTags = vi.spyOn(tagQueries, 'listTags');

    expect(ids(await recall())).toEqual([above]);
    expect(listTags).not.toHaveBeenCalled();
  });

  it('returns a tagged memory below the floor, and still not an untagged one', async () => {
    configure({ tagRescue: true, tagBoost: 0.05 });
    const tagged = memory(0.5, 'tagged');
    memory(0.5, 'untagged');
    const above = memory(0.7, 'above');
    tag(tagged, 'a similar search', 0.9);
    const listTags = vi.spyOn(tagQueries, 'listTags');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const results = await recall();
    expect(ids(results)).toEqual([above, tagged]);
    expect(results[1].score).toBeCloseTo(0.55, 5);
    expect(results[1].similarity).toBeCloseTo(0.5, 5);
    expect(listTags).toHaveBeenCalledTimes(1);
    // The floor note counts the untagged one only.
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain('1 candidate in cortex');
  });

  it('works with tagBoost at 0, and then adds nothing to the score', async () => {
    configure({ tagRescue: true });
    const tagged = memory(0.5, 'tagged');
    tag(tagged, 'a similar search', 0.9);

    const results = await recall();
    expect(ids(results)).toEqual([tagged]);
    expect(results[0].score).toBeCloseTo(0.5, 5);
  });

  it('does not rescue by a tag whose search is not similar enough', async () => {
    configure({ tagRescue: true });
    tag(memory(0.5, 'tagged'), 'a different subject', 0.6);

    expect(await recall()).toEqual([]);
  });

  it('fetches a tagged memory the vector search did not reach', async () => {
    // A limit of 2 fetches the 10 closest; 20 are closer, all below the floor.
    for (let i = 0; i < 20; i++) memory(0.55, `closer ${i}`);
    const tagged = memory(0.3, 'tagged');
    tag(tagged, 'a similar search', 0.9);

    configure({ tagBoost: 0.05 });
    expect(await recall({ limit: 2 })).toEqual([]);
    configure({ tagRescue: true, tagBoost: 0.05 });
    expect(ids(await recall({ limit: 2 }))).toEqual([tagged]);
  });

  it('is ranked by score with the rest, so it can miss the limit', async () => {
    configure({ tagRescue: true });
    const above = memory(0.7, 'above');
    tag(memory(0.5, 'tagged'), 'a similar search', 0.9);

    expect(ids(await recall({ limit: 1 }))).toEqual([above]);
  });

  it('keeps the metadata filters', async () => {
    configure({ tagRescue: true });
    memory(0.7, 'above');
    getCortexDb(CORTEX).prepare("UPDATE memories SET kind = 'event'").run();
    const tagged = memory(0.5, 'tagged');
    tag(tagged, 'a similar search', 0.9);

    expect(ids(await recall())).toContain(tagged);
    expect(ids(await recall({ kind: 'event' }))).not.toContain(tagged);
  });

  it('rejects an about.threshold out of range, and a value that is not true or false', async () => {
    memory(0.7, 'm');
    configure({ tagRescue: true }, { threshold: 2 });
    await expect(recall()).rejects.toThrow(/about\.threshold/);
    configure({ tagRescue: 'yes' }, {});
    await expect(recall()).rejects.toThrow(/tagRescue/);
  });
});

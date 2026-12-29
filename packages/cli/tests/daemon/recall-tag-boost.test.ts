/**
 * Recall favours memories tagged under similar searches (config.recall.tagBoost).
 *
 * A memory tagged under searches close to the current one gets `tagBoost`
 * added to its score per distinct similar search, up to three. Off by default.
 * It reorders the matches; it does not bring back a memory below the floor.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';
import { insertTag } from '../../src/db/tag-queries.js';
import { handleRecall } from '../../src/daemon/recall.js';
import { saveConfig, getConfig } from '../../src/lib/config.js';
import * as embedModule from '../../src/lib/embed.js';

const DIM = 8;
const CORTEX = 'tag-boost-test';

/** A unit vector whose cosine with axis 0 is `cos`. */
function cosToAxis0(cos: number): Float32Array {
  const v = new Float32Array(DIM);
  v[0] = cos;
  v[1] = Math.sqrt(Math.max(0, 1 - cos * cos));
  return v;
}
const QUERY = cosToAxis0(1);
const toBlob = (vec: Float32Array): Uint8Array => new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);

describe('handleRecall: memories tagged under similar searches rank higher', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  function configure(recall: Record<string, unknown>, about?: Record<string, unknown>): void {
    saveConfig({ ...getConfig(), recall: { relevanceFloor: -1, recencyDecay: 0, ...recall }, ...(about ? { about } : {}) });
  }

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-tag-boost-'));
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
    insertTag(CORTEX, { query: search, embedding: cosToAxis0(cos), embeddingModel: model, memoryId, source: 'live' });
  }

  async function recall(): Promise<{ id: string; score: number; similarity: number }[]> {
    return await handleRecall({ cortex: CORTEX, query: 'q', limit: 50 }) as { id: string; score: number; similarity: number }[];
  }
  const scoreOf = (results: { id: string; score: number }[], id: string): number => results.find((r) => r.id === id)!.score;

  it('is off by default: a tag changes nothing', async () => {
    configure({});
    const tagged = memory(0.7, 'tagged');
    const plain = memory(0.7, 'plain');
    tag(tagged, 'a similar search', 0.9);

    const results = await recall();
    expect(scoreOf(results, tagged)).toBeCloseTo(scoreOf(results, plain), 10);
  });

  it('lifts a memory tagged under a similar search above a closer untagged one', async () => {
    configure({ tagBoost: 0.05 });
    const tagged = memory(0.70, 'tagged');
    const plain = memory(0.73, 'plain');
    tag(tagged, 'a similar search', 0.9);

    const results = await recall();
    expect(scoreOf(results, tagged)).toBeCloseTo(0.75, 5);
    expect(results.findIndex((r) => r.id === tagged)).toBeLessThan(results.findIndex((r) => r.id === plain));
    // The reported similarity is still the raw cosine.
    expect(results.find((r) => r.id === tagged)!.similarity).toBeCloseTo(0.70, 5);
  });

  it('adds the boost per distinct similar search, up to three', async () => {
    configure({ tagBoost: 0.05 });
    const once = memory(0.6, 'once');
    const twice = memory(0.6, 'twice');
    const five = memory(0.6, 'five');
    tag(once, 's1', 0.9);
    tag(twice, 's1', 0.9);
    tag(twice, 's2', 0.85);
    for (const s of ['s1', 's2', 's3', 's4', 's5']) tag(five, s, 0.9);

    const results = await recall();
    expect(scoreOf(results, once)).toBeCloseTo(0.65, 5);
    expect(scoreOf(results, twice)).toBeCloseTo(0.70, 5);
    expect(scoreOf(results, five)).toBeCloseTo(0.75, 5);
  });

  it('counts the same search text once, however many tag rows carry it', async () => {
    configure({ tagBoost: 0.05 });
    const m = memory(0.6, 'm');
    tag(m, 'same search', 0.9);
    tag(m, 'same search', 0.9);

    expect(scoreOf(await recall(), m)).toBeCloseTo(0.65, 5);
  });

  it('ignores a tag whose search is not similar enough', async () => {
    configure({ tagBoost: 0.05 });
    const m = memory(0.7, 'm');
    tag(m, 'a different subject', 0.6);

    expect(scoreOf(await recall(), m)).toBeCloseTo(0.7, 5);
  });

  it('uses about.threshold to decide what is similar', async () => {
    configure({ tagBoost: 0.05 }, { threshold: 0.5 });
    const m = memory(0.7, 'm');
    tag(m, 'a looser match', 0.6);

    expect(scoreOf(await recall(), m)).toBeCloseTo(0.75, 5);
  });

  it('ignores tags embedded with another model', async () => {
    configure({ tagBoost: 0.05 });
    const m = memory(0.7, 'm');
    tag(m, 'a similar search', 0.9, 'some/other-model');

    expect(scoreOf(await recall(), m)).toBeCloseTo(0.7, 5);
  });

  it('does not bring back a memory below the relevance floor', async () => {
    configure({ tagBoost: 0.2, relevanceFloor: 0.6 });
    const below = memory(0.5, 'below the floor, tagged');
    const above = memory(0.7, 'above the floor');
    tag(below, 'a similar search', 0.9);

    const ids = (await recall()).map((r) => r.id);
    expect(ids).toContain(above);
    expect(ids).not.toContain(below);
  });

  it('rejects an about.threshold out of range when the boost is on, and ignores it when off', async () => {
    memory(0.7, 'm');
    configure({ tagBoost: 0.05 }, { threshold: 2 });
    await expect(recall()).rejects.toThrow(/about\.threshold/);
    configure({}, { threshold: 2 });
    await expect(recall()).resolves.toHaveLength(1);
  });

  it('rejects a negative tagBoost', async () => {
    configure({ tagBoost: -0.1 });
    memory(0.7, 'm');
    await expect(recall()).rejects.toThrow(/tagBoost/);
  });
});

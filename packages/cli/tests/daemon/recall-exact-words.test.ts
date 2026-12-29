/**
 * Recall returns memories that contain the exact words searched for, even when
 * their similarity is below the relevance floor.
 *
 * Similarities here are set by hand, at the levels measured with the real
 * model: about 0.35 to 0.6 for one word against a memory that contains it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory, tombstoneMemory } from '../../src/db/memory-queries.js';
import { handleRecall } from '../../src/daemon/recall.js';
import { searchWords } from '../../src/lib/keyword-match.js';
import * as embedModule from '../../src/lib/embed.js';

const CORTEX = 'exact-words-test';
const WALNUTS = 'Person B is allergic to walnuts and keeps an epinephrine pen in the car';

describe('recall — exact words', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-exact-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
    vi.spyOn(embedModule, 'default').mockResolvedValue(new Float32Array([1, 0]));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  function add(content: string, similarity: number): string {
    const { id } = insertMemory(CORTEX, { ts: '2026-05-01T00:00:00Z', author: 'test', content });
    const vec = new Float32Array([similarity, Math.sqrt(1 - similarity ** 2)]);
    getCortexDb(CORTEX).prepare('UPDATE memories SET embedding = ? WHERE id = ?')
      .run(new Uint8Array(vec.buffer), id);
    return id;
  }
  /** Unrelated memories, so a word's rarity means something. */
  function addFiller(count: number, similarity: number): void {
    for (let i = 0; i < count; i++) add(`the weekly plan for project number${i} is on track`, similarity);
  }
  const search = async (query: string, limit = 8): Promise<string[]> =>
    (await handleRecall({ cortex: CORTEX, query, limit })).map((r) => r.id);

  it.each(['walnuts', 'epinephrine', 'Walnuts?'])('finds the one memory containing "%s"', async (query) => {
    const id = add(WALNUTS, 0.4);
    addFiller(30, 0.5);
    expect(await search(query)).toEqual([id]);
  });

  it('finds every memory with a name, past more similar ones the vector search fetches first', async () => {
    const ids = [0.46, 0.45, 0.43, 0.41].map((s, i) => add(`Lunch with Ottoline, visit ${i}`, s));
    addFiller(160, 0.5);
    expect((await search('Ottoline')).sort()).toEqual(ids.sort());
  });

  it('finds a name among other words', async () => {
    const id = add('Ottoline prefers the train', 0.4);
    addFiller(100, 0.5);
    expect(await search('Ottoline plan for the project')).toContain(id);
  });

  it('ranks an exact match above a slightly more similar memory without the word', async () => {
    const other = add('someone else entirely', 0.7);
    const id = add('Ottoline prefers the train', 0.62);
    addFiller(20, 0.1);
    expect(await search('Ottoline')).toEqual([id, other]);
  });

  it('returns nothing for an unrelated search that shares only ordinary words', async () => {
    add(WALNUTS, 0.4);
    addFiller(30, 0.5);
    expect(await search('the capital of mongolia is where')).toEqual([]);
  });

  it('returns nothing below the floor for a sentence of ordinary words', async () => {
    for (let i = 0; i < 60; i++) add(`what is the state of the kitchen in week ${i}`, 0.5);
    add('the plan is with Ottoline', 0.4);
    for (let i = 0; i < 9; i++) add(`a plan for garden bed ${i}`, 0.4);
    expect(await search('what is the plan')).toEqual([]);
  });

  it('keeps metadata filters and leaves out deleted memories', async () => {
    const id = add(WALNUTS, 0.4);
    addFiller(5, 0.1);
    expect(await handleRecall({ cortex: CORTEX, query: 'walnuts', limit: 8, kind: 'event' })).toEqual([]);
    tombstoneMemory(CORTEX, id);
    expect(await search('walnuts')).toEqual([]);
  });

  it.each(['walnuts AND', 'NOT "walnuts', 'walnuts*', "walnuts' OR"])('reads %j as words, not query syntax', async (query) => {
    const id = add(WALNUTS, 0.4);
    addFiller(30, 0.1);
    expect(await search(query)).toContain(id);
  });

  it('copes with a search that has no words', async () => {
    add(WALNUTS, 0.4);
    expect(await search('?!')).toEqual([]);
    expect(searchWords("What's Zoë's plan? plan")).toEqual(['what', 's', 'zoë', 'plan']);
  });
});

/**
 * Recall's `seen_session_id`: leave out what a session has already seen, and
 * note nothing against it. The prompt hook sends it in `hook.mode` "prompt".
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';
import { handleRecall } from '../../src/daemon/recall.js';
import {
  handleSessionSearches,
  recordSessionInjected,
  recordSessionSearch,
  resetSessionSearchesForTest,
  sessionCountForTest,
} from '../../src/daemon/session-searches.js';
import { saveConfig, type Config } from '../../src/lib/config.js';
import * as embedModule from '../../src/lib/embed.js';
import * as gitModule from '../../src/lib/git.js';

const CORTEX = 'seen-a';
const OTHER = 'seen-b';

describe('recall: seen_session_id', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-recall-seen-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
    resetSessionSearchesForTest();
    saveConfig({ cortex: { active: CORTEX }, recall: { recencyDecay: 0 } } as Config);
    vi.spyOn(gitModule, 'listLocalBranches').mockReturnValue([CORTEX, OTHER]);
    vi.spyOn(embedModule, 'default').mockResolvedValue(new Float32Array([1, 0]));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSessionSearchesForTest();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  function memory(cortex: string, cos: number, content: string): string {
    const { id } = insertMemory(cortex, { ts: '2026-05-01T00:00:00Z', author: 'test', content });
    const vec = new Float32Array([cos, Math.sqrt(1 - cos ** 2)]);
    getCortexDb(cortex).prepare('UPDATE memories SET embedding = ? WHERE id = ?').run(new Uint8Array(vec.buffer), id);
    return id;
  }
  const ids = async (params: Record<string, unknown>): Promise<string[]> =>
    (await handleRecall({ query: 'orchard', ...params })).map((r) => r.id);

  it('leaves out what the session has seen and fills the limit from the rest, in one cortex', async () => {
    // More seen memories than the search fetches for a limit of 2 (10).
    const seen = Array.from({ length: 12 }, (_, i) => memory(CORTEX, 0.9, `seen ${i}`));
    const next = [memory(CORTEX, 0.8, 'next'), memory(CORTEX, 0.75, 'after that')];
    memory(CORTEX, 0.7, 'past the limit');
    recordSessionSearch('s', 'an earlier search', seen.slice(0, 6));
    recordSessionInjected('s', seen.slice(6));

    expect(await ids({ cortex: CORTEX, limit: 2, seen_session_id: 's' })).toEqual(next);
    // Another session has seen none of them.
    expect(seen).toEqual(expect.arrayContaining(await ids({ cortex: CORTEX, limit: 2, seen_session_id: 'other' })));
  });

  it('does the same across cortexes', async () => {
    const a = memory(CORTEX, 0.9, 'seen in a');
    const b = memory(OTHER, 0.85, 'seen in b');
    const next = [memory(OTHER, 0.8, 'next in b'), memory(CORTEX, 0.75, 'next in a')];
    recordSessionInjected('s', [a, b]);

    expect(await ids({ limit: 2 })).toEqual([a, b]);
    expect(await ids({ limit: 2, seen_session_id: 's' })).toEqual(next);
  });

  it('leaves out a seen memory that holds the exact words', async () => {
    const exact = memory(CORTEX, 0.4, 'the orchard was pruned');
    for (let i = 0; i < 20; i++) memory(CORTEX, 0.1, `filler number${i}`);
    expect(await ids({ cortex: CORTEX, limit: 5 })).toEqual([exact]);
    recordSessionInjected('s', [exact]);
    expect(await ids({ cortex: CORTEX, limit: 5, seen_session_id: 's' })).toEqual([]);
  });

  it('applies to keyword search too', async () => {
    const one = memory(CORTEX, 0.9, 'orchard one');
    const two = memory(CORTEX, 0.9, 'orchard two');
    recordSessionInjected('s', [one]);
    expect(await ids({ cortex: CORTEX, limit: 1, no_embed: true, seen_session_id: 's' })).toEqual([two]);
    expect(await ids({ limit: 1, no_embed: true, seen_session_id: 's' })).toEqual([two]);
  });

  it('does not note the search against the session, or create the session', async () => {
    memory(CORTEX, 0.9, 'a memory');
    expect(await ids({ limit: 5, seen_session_id: 's' })).toHaveLength(1);
    expect(sessionCountForTest()).toBe(0);
    expect(handleSessionSearches({ session_id: 's' }).searches).toEqual([]);
  });

  it.each([[''], [7], [null]])('refuses %j as the session id', async (value) => {
    await expect(handleRecall({ query: 'orchard', seen_session_id: value })).rejects.toThrow(/seen_session_id/);
  });
});

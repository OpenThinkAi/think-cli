/**
 * AGT-2848 (D-18, D-19) — the session's seen-list: the memory ids its recalls
 * returned and the ids the prompt hook injected, held in the daemon's memory,
 * and the `about` method leaving them out when given the session id.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';
import { insertTag } from '../../src/db/tag-queries.js';
import { handleAbout, resetAboutQueryVectorsForTest } from '../../src/daemon/about-handler.js';
import { dispatchRequest } from '../../src/daemon/protocol.js';
import {
  recordSessionSearch,
  recordSessionInjected,
  getSessionSeenIds,
  getSessionSearches,
  handleSessionSeen,
  handleSessionCompacted,
  resetSessionSeen,
  resetSessionSearchesForTest,
  MAX_SEARCHES_PER_SESSION,
  sessionCountForTest,
  SESSION_IDLE_MS,
  MAX_INJECTED_PER_SESSION,
  MAX_SEEN_ID_LENGTH,
} from '../../src/daemon/session-searches.js';
import { saveConfig, type Config } from '../../src/lib/config.js';
import * as embedModule from '../../src/lib/embed.js';
import * as gitModule from '../../src/lib/git.js';

describe('the session seen-list (AGT-2848)', () => {
  let clock = 0;
  beforeEach(() => {
    clock = 1_000_000;
    resetSessionSearchesForTest(() => clock);
  });
  afterEach(() => resetSessionSearchesForTest());

  it("holds the ids the session's recalls returned and the ids the hook injected", () => {
    recordSessionSearch('s1', 'first', ['a', 'b']);
    recordSessionSearch('s1', 'second', ['b', 'c']);
    recordSessionInjected('s1', ['d']);
    expect([...getSessionSeenIds('s1')].sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps sessions apart', () => {
    recordSessionSearch('s1', 'q', ['a']);
    recordSessionInjected('s2', ['b']);
    expect([...getSessionSeenIds('s1')]).toEqual(['a']);
    expect([...getSessionSeenIds('s2')]).toEqual(['b']);
  });

  it('is empty for an unknown session, and reading it creates nothing', () => {
    expect(getSessionSeenIds('nobody').size).toBe(0);
    expect(sessionCountForTest()).toBe(0);
  });

  it('noting injected ids does not add a search', () => {
    recordSessionSearch('s1', 'q', ['a']);
    recordSessionInjected('s1', ['b']);
    expect(getSessionSearches('s1').map((s) => s.query)).toEqual(['q']);
  });

  it('is dropped with the session when the session goes idle', () => {
    recordSessionInjected('s1', ['a']);
    clock += SESSION_IDLE_MS;
    expect(getSessionSeenIds('s1').size).toBe(0);
    expect(sessionCountForTest()).toBe(0);
  });

  it(`holds at most ${MAX_INJECTED_PER_SESSION} injected ids, dropping the oldest`, () => {
    recordSessionInjected('s1', Array.from({ length: MAX_INJECTED_PER_SESSION }, (_, i) => `id-${i}`));
    recordSessionInjected('s1', ['id-0', 'new']);
    const seen = getSessionSeenIds('s1');
    expect(seen.size).toBe(MAX_INJECTED_PER_SESSION);
    expect(seen.has('id-0')).toBe(true); // noted again, so newest
    expect(seen.has('new')).toBe(true);
    expect(seen.has('id-1')).toBe(false);
  });

  it('the session_seen method notes ids and refuses bad params', () => {
    expect(handleSessionSeen({ session_id: 's1', ids: ['a', 'b'] })).toEqual({ session_id: 's1' });
    expect(handleSessionSeen({ session_id: 's1', ids: [] })).toEqual({ session_id: 's1' });
    expect([...getSessionSeenIds('s1')].sort()).toEqual(['a', 'b']);
    const tooLong = 'x'.repeat(MAX_SEEN_ID_LENGTH + 1);
    for (const bad of [{}, { session_id: '' , ids: [] }, { session_id: 's1' }, { session_id: 's1', ids: 'a' }, { session_id: 's1', ids: [''] }, { session_id: 's1', ids: [3] }, { session_id: 's1', ids: [tooLong] }]) {
      expect(() => handleSessionSeen(bad as Record<string, unknown>)).toThrow();
    }
  });

  it('session_seen is a daemon method', async () => {
    const written: string[] = [];
    const sock = { write: (s: string) => { written.push(s); return true; } } as unknown as import('node:net').Socket;
    await dispatchRequest(sock, { request_id: 'r1', method: 'session_seen', params: { session_id: 's9', ids: ['x'] } });
    expect(JSON.parse(written.join('').trim())).toMatchObject({ request_id: 'r1', result: { session_id: 's9' } });
    expect([...getSessionSeenIds('s9')]).toEqual(['x']);
  });
});

describe('the seen-list resets when the context is compacted (AGT-2849)', () => {
  let clock = 0;
  beforeEach(() => {
    clock = 1_000_000;
    resetSessionSearchesForTest(() => clock);
  });
  afterEach(() => resetSessionSearchesForTest());

  it('forgets injected ids and recalled ids, and keeps the searches', () => {
    recordSessionSearch('s1', 'first', ['a']);
    recordSessionInjected('s1', ['b']);
    resetSessionSeen('s1');
    expect(getSessionSeenIds('s1').size).toBe(0);
    expect(getSessionSearches('s1').map((s) => s.query)).toEqual(['first']);
  });

  it('what is recalled or injected after it is seen again', () => {
    recordSessionSearch('s1', 'first', ['a']);
    resetSessionSeen('s1');
    recordSessionSearch('s1', 'second', ['c']);
    recordSessionInjected('s1', ['d']);
    expect([...getSessionSeenIds('s1')].sort()).toEqual(['c', 'd']);
  });

  it('keeps sessions apart, and an unknown session is not created', () => {
    recordSessionSearch('s1', 'q', ['a']);
    resetSessionSeen('s2');
    expect([...getSessionSeenIds('s1')]).toEqual(['a']);
    expect(sessionCountForTest()).toBe(1);
  });

  it('stays right when old searches are dropped past the cap', () => {
    recordSessionSearch('s1', 'before', ['old']);
    resetSessionSeen('s1');
    for (let i = 0; i < MAX_SEARCHES_PER_SESSION; i++) recordSessionSearch('s1', `q${i}`, [`id-${i}`]);
    const seen = getSessionSeenIds('s1');
    expect(seen.has('old')).toBe(false);
    expect(seen.size).toBe(MAX_SEARCHES_PER_SESSION);
  });

  it('counts as activity', () => {
    recordSessionSearch('s1', 'q', ['a']);
    clock += SESSION_IDLE_MS - 1;
    resetSessionSeen('s1');
    clock += SESSION_IDLE_MS - 1;
    expect(getSessionSearches('s1')).toHaveLength(1);
  });

  it('the session_compacted method resets, refuses bad params, and is a daemon method', async () => {
    recordSessionInjected('s1', ['a']);
    expect(handleSessionCompacted({ session_id: 's1' })).toEqual({ session_id: 's1' });
    expect(getSessionSeenIds('s1').size).toBe(0);
    for (const bad of [{}, { session_id: '' }, { session_id: 3 }]) {
      expect(() => handleSessionCompacted(bad as Record<string, unknown>)).toThrow();
    }
    recordSessionInjected('s9', ['x']);
    const written: string[] = [];
    const sock = { write: (s: string) => { written.push(s); return true; } } as unknown as import('node:net').Socket;
    await dispatchRequest(sock, { request_id: 'r2', method: 'session_compacted', params: { session_id: 's9' } });
    expect(JSON.parse(written.join('').trim())).toMatchObject({ request_id: 'r2', result: { session_id: 's9' } });
    expect(getSessionSeenIds('s9').size).toBe(0);
  });
});

describe('about leaves out what the session has seen (AGT-2848)', () => {
  const CORTEX = 'seen-cortex';
  const VEC = new Float32Array([1, 0, 0]);
  const ID = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
  let tmpHome: string;
  let originalHome: string | undefined;
  let embedSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-seen-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
    resetSessionSearchesForTest();
    resetAboutQueryVectorsForTest();
    saveConfig({ cortex: { active: CORTEX } } as Config);
    getCortexDb(CORTEX);
    vi.spyOn(gitModule, 'listLocalBranches').mockReturnValue([CORTEX]);
    embedSpy = vi.spyOn(embedModule, 'default').mockResolvedValue(VEC);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    for (let n = 1; n <= 4; n++) {
      insertMemory(CORTEX, { id: ID(n), ts: `2026-11-2${n}T00:00:00Z`, author: 't', content: `memory ${n}` });
      insertTag(CORTEX, { query: 'q', embedding: VEC, embeddingModel: embedModule.EMBEDDING_MODEL_NAME, memoryId: ID(n), source: 'live' });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSessionSearchesForTest();
    resetAboutQueryVectorsForTest();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('skips memories the session recalled or was shown, and fills the limit from the rest', async () => {
    recordSessionSearch('s', 'q', [ID(4)]);
    recordSessionInjected('s', [ID(3)]);
    const result = await handleAbout({ query: 'q', limit: 2, session_id: 's' });
    expect(result.memories.map((m) => m.id)).toEqual([ID(2), ID(1)]);
  });

  it('without a session id returns everything, as `think about` does', async () => {
    recordSessionInjected('s', [ID(4), ID(3)]);
    const result = await handleAbout({ query: 'q', limit: 2 });
    expect(result.memories.map((m) => m.id)).toEqual([ID(4), ID(3)]);
  });

  it('returns nothing, without embedding, when the session has seen every tagged memory', async () => {
    recordSessionInjected('s', [ID(1), ID(2), ID(3), ID(4)]);
    expect((await handleAbout({ query: 'q', session_id: 's' })).memories).toEqual([]);
    expect(embedSpy).not.toHaveBeenCalled();
  });

  it('notes nothing against the session', async () => {
    recordSessionSearch('s', 'q', []);
    await handleAbout({ query: 'q', session_id: 's' });
    expect(getSessionSeenIds('s').size).toBe(0);
    expect(getSessionSearches('s')).toHaveLength(1);
  });

  it('refuses a session id that is not a non-empty string', async () => {
    await expect(handleAbout({ query: 'q', session_id: '' })).rejects.toThrow(/session_id/);
    await expect(handleAbout({ query: 'q', session_id: 7 })).rejects.toThrow(/session_id/);
  });
});

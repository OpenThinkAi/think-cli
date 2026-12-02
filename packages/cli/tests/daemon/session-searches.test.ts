/**
 * AGT-2837 (D-17, D-19) — the daemon remembers each recall's search text and
 * returned ids per session, in memory only, and returns them through the
 * `session_searches` request.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';
import { handleRecall } from '../../src/daemon/recall.js';
import { parseLineFraming, dispatchRequest } from '../../src/daemon/protocol.js';
import { daemonRpc } from '../../src/lib/daemon-client.js';
import {
  recordSessionSearch,
  getSessionSearches,
  handleSessionSearches,
  resetSessionSearchesForTest,
  sessionCountForTest,
  SESSION_IDLE_MS,
  MAX_SESSIONS,
  MAX_SEARCHES_PER_SESSION,
  type SessionSearchesResult,
} from '../../src/daemon/session-searches.js';
import { saveConfig, getConfig } from '../../src/lib/config.js';
import * as embedModule from '../../src/lib/embed.js';

const DIM = 3;
function axis(pos: number): Float32Array {
  const v = new Float32Array(DIM);
  v[pos % DIM] = 1.0;
  return v;
}

const CORTEX = 'session-searches-test';

/** Every file under `dir` mapped to a hash of its bytes. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      // SQLite's -shm file is the WAL's shared-memory read index: any reader
      // updates its read marks, so it is not stored data.
      else if (p.endsWith('-shm')) continue;
      else out[p] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

describe('session searches store', () => {
  let clock = 0;
  beforeEach(() => {
    clock = 1_000_000;
    resetSessionSearchesForTest(() => clock);
  });
  afterEach(() => resetSessionSearchesForTest());

  it('records search text and ids per session, oldest first', () => {
    recordSessionSearch('s1', 'first search', ['a', 'b']);
    recordSessionSearch('s2', 'other session', ['c']);
    recordSessionSearch('s1', 'second search', []);
    const s1 = getSessionSearches('s1');
    expect(s1.map((s) => s.query)).toEqual(['first search', 'second search']);
    expect(s1[0].ids).toEqual(['a', 'b']);
    expect(s1[1].ids).toEqual([]);
    expect(getSessionSearches('s2').map((s) => s.query)).toEqual(['other session']);
  });

  it('returns an empty list for an unknown session without creating it', () => {
    expect(getSessionSearches('nope')).toEqual([]);
    expect(sessionCountForTest()).toBe(0);
  });

  it('drops a session after it has been idle for the set time', () => {
    recordSessionSearch('old', 'q', ['a']);
    clock += SESSION_IDLE_MS - 1;
    recordSessionSearch('fresh', 'q', ['b']);
    expect(getSessionSearches('old')).toHaveLength(1); // lookup refreshes it
    clock += SESSION_IDLE_MS - 1;
    expect(getSessionSearches('old')).toHaveLength(1);
    clock += SESSION_IDLE_MS;
    expect(getSessionSearches('old')).toEqual([]);
    expect(getSessionSearches('fresh')).toEqual([]);
    expect(sessionCountForTest()).toBe(0);
  });

  it('bounds the number of sessions, dropping the least recently active', () => {
    for (let i = 0; i < MAX_SESSIONS; i++) {
      clock += 1;
      recordSessionSearch(`s${i}`, 'q', []);
    }
    clock += 1;
    getSessionSearches('s0'); // s0 is now the most recently active
    clock += 1;
    recordSessionSearch('extra', 'q', []);
    expect(sessionCountForTest()).toBe(MAX_SESSIONS);
    expect(getSessionSearches('s0')).toHaveLength(1);
    expect(getSessionSearches('s1')).toEqual([]);
    expect(getSessionSearches('extra')).toHaveLength(1);
  });

  it('bounds the searches per session, dropping the oldest', () => {
    for (let i = 0; i < MAX_SEARCHES_PER_SESSION + 5; i++) {
      recordSessionSearch('s', `q${i}`, []);
    }
    const searches = getSessionSearches('s');
    expect(searches).toHaveLength(MAX_SEARCHES_PER_SESSION);
    expect(searches[0].query).toBe('q5');
  });

  it('handleSessionSearches rejects a missing session_id', () => {
    expect(() => handleSessionSearches({})).toThrow(/session_id/);
    expect(() => handleSessionSearches({ session_id: '' })).toThrow(/session_id/);
  });
});

describe('recall notes its search against the session (AGT-2837)', () => {
  let originalHome: string | undefined;
  let tmpHome: string;
  let memId: string;

  beforeEach(() => {
    resetSessionSearchesForTest();
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-session-searches-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();

    const db = getCortexDb(CORTEX);
    const mem = insertMemory(CORTEX, {
      ts: new Date().toISOString(),
      author: 'test',
      content: 'the daemon socket lives in the think home',
    });
    memId = mem.id;
    db.prepare('UPDATE memories SET embedding = ? WHERE id = ?').run(
      new Uint8Array(axis(0).buffer),
      memId,
    );
    saveConfig({ ...getConfig(), recall: { relevanceFloor: -1 } });
    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSessionSearchesForTest();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('records the exact search text and returned ids for a recall with a session id', async () => {
    const query = '  Where does the Daemon socket live?  ';
    const results = await handleRecall({ cortex: CORTEX, query, session_id: 'sess-1', source: 'recall' });
    expect(results.map((r) => r.id)).toContain(memId);

    const searches = getSessionSearches('sess-1');
    expect(searches).toHaveLength(1);
    expect(searches[0].query).toBe(query);
    expect(searches[0].ids).toEqual(results.map((r) => r.id));
  });

  it('records nothing for a recall with no session id', async () => {
    await handleRecall({ cortex: CORTEX, query: 'socket' });
    await handleRecall({ cortex: CORTEX, query: 'socket', session_id: '' });
    expect(sessionCountForTest()).toBe(0);
  });

  it("does not record the hook's own recall of the user's message", async () => {
    await handleRecall({ cortex: CORTEX, query: 'user prompt', session_id: 'sess-h', source: 'hook' });
    expect(getSessionSearches('sess-h')).toEqual([]);
  });

  it('writes nothing to disk: index and usage files are unchanged', async () => {
    // Covers the cortex index files and usage.db (which must not be created).
    const before = snapshot(tmpHome);
    expect(Object.keys(before).some((p) => p.includes(CORTEX))).toBe(true);

    await handleRecall({ cortex: CORTEX, query: 'socket', session_id: 'sess-disk', source: 'mcp' });
    getSessionSearches('sess-disk');

    expect(snapshot(tmpHome)).toEqual(before);
    expect(getSessionSearches('sess-disk')).toHaveLength(1);
  });

  it('the session_searches daemon request returns the searches and ids', async () => {
    const results = await handleRecall({ cortex: CORTEX, query: 'socket home', session_id: 'sess-rpc' });

    const sockDir = mkdtempSync(join(tmpdir(), 'tss-'));
    const socketPath = join(sockDir, 's.sock');
    const server = net.createServer((sock) => {
      (async () => {
        for await (const req of parseLineFraming(sock)) await dispatchRequest(sock, req);
      })().catch(() => sock.destroy());
    });
    await new Promise<void>((res) => server.listen(socketPath, () => res()));
    try {
      const out = (await daemonRpc('session_searches', { session_id: 'sess-rpc' }, { socketPath })) as SessionSearchesResult;
      expect(out.session_id).toBe('sess-rpc');
      expect(out.searches).toHaveLength(1);
      expect(out.searches[0].query).toBe('socket home');
      expect(out.searches[0].ids).toEqual(results.map((r) => r.id));

      const empty = (await daemonRpc('session_searches', { session_id: 'unknown' }, { socketPath })) as SessionSearchesResult;
      expect(empty.searches).toEqual([]);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(sockDir, { recursive: true, force: true });
    }
  }, 15_000);
});

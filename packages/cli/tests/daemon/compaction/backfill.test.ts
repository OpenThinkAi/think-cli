/**
 * think-cli#121 — controlled backfill.
 *
 * Coverage:
 *  - resolveBackfillConfig: defaults, valid values, and that an invalid
 *    `startupBackfill` means "off", never "all".
 *  - Startup backfill modes: all / own / off, the cap, and the log line that
 *    names other authors' entries.
 *  - Interrupted-row recovery follows the mode.
 *  - Designated compactor pass: opt-in, every author, bounded, skipped while
 *    the queue is busy.
 *  - compaction_backfill_plan: selection, filters, limit, and that planning
 *    and estimating write nothing.
 *  - compaction_run_one: compacts through the real pipeline with a mocked
 *    LLM, review mode, the time-order guard, and failure classification.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Every text embeds to the same vector, so every pair has cosine 1 and the
// triage gate always passes.
const MOCK_EMBEDDING = Float32Array.from({ length: 384 }, (_, i) => (i + 1) / 384);

vi.mock('@huggingface/transformers', () => ({
  pipeline: vi.fn().mockResolvedValue(
    vi.fn().mockResolvedValue({ data: MOCK_EMBEDDING }),
  ),
}));

// The LLM call. Tests set `runCompactionMock` per case; the prompt builder
// and token estimator in the same module stay real.
const { runCompactionMock } = vi.hoisted(() => ({ runCompactionMock: vi.fn() }));
vi.mock('../../../src/daemon/compaction/call.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../../src/daemon/compaction/call.js')>();
  return { ...mod, runCompaction: runCompactionMock };
});

let thinkHome: string;

function setupThinkHome(compaction?: Record<string, unknown>): void {
  thinkHome = mkdtempSync(join(tmpdir(), 'think-backfill-test-'));
  process.env.THINK_HOME = thinkHome;
  const configDir = join(thinkHome, 'config');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({
      peerId: 'peer-me',
      cortex: { author: 'me' },
      ...(compaction ? { compaction } : {}),
    }) + '\n',
    { mode: 0o600 },
  );
}

async function teardown(): Promise<void> {
  const { pushDebouncer } = await import('../../../src/daemon/push-debouncer.js');
  pushDebouncer._gitOverride = undefined;
  const { closeAllCortexDbs } = await import('../../../src/db/engrams.js');
  closeAllCortexDbs();
  delete process.env.THINK_HOME;
  rmSync(thinkHome, { recursive: true, force: true });
  vi.clearAllMocks();
  runCompactionMock.mockReset();
}

interface Seed {
  id: string;
  ts: string;
  author?: string;
  peer?: string;
  content?: string;
  topics?: string[];
  status?: string | null;
  embedded?: boolean;
  indexed?: boolean;
}

/** Write one L1 page and index its lines into L2 with embeddings + vectors. */
async function seed(cortex: string, entries: Seed[]): Promise<void> {
  const { getCortexDb } = await import('../../../src/db/engrams.js');
  const { pushDebouncer } = await import('../../../src/daemon/push-debouncer.js');
  // A compaction notifies the push debouncer; keep its git call in-process.
  pushDebouncer._gitOverride = async () => '';

  const repoDir = join(thinkHome, 'repo', cortex);
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(
    join(repoDir, '000001.jsonl'),
    entries.map((e) => JSON.stringify({
      id: e.id,
      ts: e.ts,
      author: e.author ?? 'me',
      origin_peer_id: e.peer ?? 'peer-me',
      kind: 'memory',
      content: e.content ?? `content of ${e.id}`,
      topics: e.topics ?? ['shared-topic'],
      supersedes: [],
      compacted_from: null,
      deleted_at: null,
    })).join('\n') + '\n',
    'utf-8',
  );

  const db = getCortexDb(cortex);
  const bytes = Buffer.from(MOCK_EMBEDDING.buffer, MOCK_EMBEDDING.byteOffset, MOCK_EMBEDDING.byteLength);
  let seq = 0;
  for (const e of entries) {
    if (e.indexed === false) continue;
    seq += 1;
    db.prepare(`
      INSERT INTO memories
        (id, ts, author, content, source_ids, created_at, deleted_at, sync_version, origin_peer_id,
         embedding, embedding_model, activity_seq, kind, topics_json, compaction_status)
      VALUES (?, ?, ?, ?, '[]', ?, NULL, 1, ?, ?, 'test-model', ?, 'memory', ?, ?)
    `).run(
      e.id, e.ts, e.author ?? 'me', e.content ?? `content of ${e.id}`, e.ts, e.peer ?? 'peer-me',
      e.embedded === false ? null : bytes, seq, JSON.stringify(e.topics ?? ['shared-topic']), e.status ?? null,
    );
  }
}

async function rowOf(cortex: string, id: string): Promise<Record<string, unknown>> {
  const { getCortexDb } = await import('../../../src/db/engrams.js');
  return getCortexDb(cortex).prepare('SELECT * FROM memories WHERE id = ?').get(id) as Record<string, unknown>;
}

async function countRows(cortex: string, table: string): Promise<number> {
  const { getCortexDb } = await import('../../../src/db/engrams.js');
  return (getCortexDb(cortex).prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function logLines(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((c) => String(c[0])).join('');
}

// ---------------------------------------------------------------------------
// resolveBackfillConfig
// ---------------------------------------------------------------------------

describe('resolveBackfillConfig (#121)', () => {
  it('defaults to today\'s behaviour: all authors, cap 100, not designated', async () => {
    const { resolveBackfillConfig } = await import('../../../src/lib/compaction-config.js');
    expect(resolveBackfillConfig(undefined)).toEqual({
      mode: 'all', cap: 100, designated: false, designatedIntervalMinutes: 15, problems: [],
    });
    expect(resolveBackfillConfig({ enabled: true })).toMatchObject({ mode: 'all', cap: 100, problems: [] });
  });

  it('takes a team default only when the local key is absent (#123)', async () => {
    const { resolveBackfillConfig } = await import('../../../src/lib/compaction-config.js');
    expect(resolveBackfillConfig(undefined, 'own')).toMatchObject({ mode: 'own', problems: [] });
    expect(resolveBackfillConfig({ startupBackfill: 'all' }, 'off')).toMatchObject({ mode: 'all' });
    // An invalid local value still fails safe; the team default does not paper over it.
    const bad = resolveBackfillConfig({ startupBackfill: 'everyone' as never }, 'all');
    expect(bad.mode).toBe('off');
    expect(bad.problems).toHaveLength(1);
  });

  it('accepts each valid value', async () => {
    const { resolveBackfillConfig } = await import('../../../src/lib/compaction-config.js');
    for (const mode of ['own', 'all', 'off'] as const) {
      expect(resolveBackfillConfig({ startupBackfill: mode })).toMatchObject({ mode, problems: [] });
    }
    expect(resolveBackfillConfig({ startupBackfillCap: 25, designated: true, designatedIntervalMinutes: 60 }))
      .toEqual({ mode: 'all', cap: 25, designated: true, designatedIntervalMinutes: 60, problems: [] });
  });

  it('an unrecognised mode means OFF, never all, and says so', async () => {
    const { resolveBackfillConfig } = await import('../../../src/lib/compaction-config.js');
    for (const bad of ['mine', 'ALL', '', true, 1, null]) {
      const resolved = resolveBackfillConfig({ startupBackfill: bad as never });
      expect(resolved.mode).toBe('off');
      expect(resolved.problems).toHaveLength(1);
      expect(resolved.problems[0]).toContain('compaction.startupBackfill');
      expect(resolved.problems[0]).toContain('own, all, off');
    }
  });

  it('reports an invalid cap, interval or designated flag and falls back to the default', async () => {
    const { resolveBackfillConfig } = await import('../../../src/lib/compaction-config.js');
    const resolved = resolveBackfillConfig({
      startupBackfillCap: 0,
      designated: 'yes' as never,
      designatedIntervalMinutes: 1.5,
    });
    expect(resolved).toMatchObject({ cap: 100, designated: false, designatedIntervalMinutes: 15 });
    expect(resolved.problems).toHaveLength(3);
    expect(resolveBackfillConfig({ startupBackfillCap: 10_001 }).problems).toHaveLength(1);
    expect(resolveBackfillConfig({ startupBackfillCap: '50' as never }).problems).toHaveLength(1);
  });

  it('flags a designated compactor with compaction turned off', async () => {
    const { resolveBackfillConfig } = await import('../../../src/lib/compaction-config.js');
    const resolved = resolveBackfillConfig({ designated: true, enabled: false });
    expect(resolved.designated).toBe(true);
    expect(resolved.problems[0]).toContain('compaction.enabled is false');
  });
});

// ---------------------------------------------------------------------------
// resolveSupersedesMode
// ---------------------------------------------------------------------------

describe('resolveSupersedesMode (#133)', () => {
  it('defaults to apply, and accepts each valid value', async () => {
    const { resolveSupersedesMode } = await import('../../../src/lib/compaction-config.js');
    expect(resolveSupersedesMode(undefined)).toEqual({ mode: 'apply', problems: [] });
    expect(resolveSupersedesMode({ enabled: true })).toEqual({ mode: 'apply', problems: [] });
    for (const mode of ['apply', 'hold', 'off'] as const) {
      expect(resolveSupersedesMode({ supersedes: mode })).toEqual({ mode, problems: [] });
    }
  });

  it('takes a team default only when the local key is absent', async () => {
    const { resolveSupersedesMode } = await import('../../../src/lib/compaction-config.js');
    expect(resolveSupersedesMode(undefined, 'off')).toEqual({ mode: 'off', problems: [] });
    expect(resolveSupersedesMode({ supersedes: 'apply' }, 'off').mode).toBe('apply');
  });

  it('an unrecognised value means HOLD, never apply, and says so', async () => {
    const { resolveSupersedesMode } = await import('../../../src/lib/compaction-config.js');
    for (const bad of ['none', 'OFF', '', false, 0, null, ['off']]) {
      const resolved = resolveSupersedesMode({ supersedes: bad as never }, 'apply');
      expect(resolved.mode).toBe('hold');
      expect(resolved.problems).toHaveLength(1);
      expect(resolved.problems[0]).toContain('compaction.supersedes');
      expect(resolved.problems[0]).toContain('apply, hold, off');
    }
  });
});

// ---------------------------------------------------------------------------
// Startup backfill modes
// ---------------------------------------------------------------------------

const TEAM: Seed[] = [
  { id: 'mine-1', ts: '2026-11-01T00:00:00.000Z' },
  { id: 'alice-1', ts: '2026-11-02T00:00:00.000Z', author: 'alice', peer: 'peer-a' },
  { id: 'alice-2', ts: '2026-11-03T00:00:00.000Z', author: 'alice', peer: 'peer-a' },
  { id: 'bob-1', ts: '2026-11-04T00:00:00.000Z', author: 'bob', peer: 'peer-b' },
  { id: 'mine-2', ts: '2026-11-05T00:00:00.000Z' },
];

describe('startup backfill modes (#121)', () => {
  afterEach(teardown);

  it('default (all): enqueues every author\'s entries and names the other authors in the log', async () => {
    setupThinkHome();
    const { CompactionQueue, scanAndEnqueueUncompacted } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'mode-all';
    await seed(cortex, TEAM);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const queue = new CompactionQueue();
    expect(scanAndEnqueueUncompacted(queue, [cortex])).toBe(5);
    expect(queue.getDepth(cortex)).toBe(5);

    const log = logLines(stderr);
    stderr.mockRestore();
    expect(log).toContain('3 of those 5 entries');
    expect(log).toContain('alice: 2, bob: 1');
    expect(log).toContain('compaction.startupBackfill');
  });

  it('own: enqueues only this machine\'s entries and logs no other-author line', async () => {
    setupThinkHome({ startupBackfill: 'own' });
    const { CompactionQueue, scanAndEnqueueUncompacted } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'mode-own';
    await seed(cortex, TEAM);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const queue = new CompactionQueue();
    expect(scanAndEnqueueUncompacted(queue, [cortex])).toBe(2);
    expect(queue.isPending('mine-1', cortex)).toBe(true);
    expect(queue.isPending('mine-2', cortex)).toBe(true);
    expect(queue.isPending('alice-1', cortex)).toBe(false);

    const log = logLines(stderr);
    stderr.mockRestore();
    expect(log).not.toContain('written by other authors');
  });

  it('off: enqueues nothing', async () => {
    setupThinkHome({ startupBackfill: 'off' });
    const { CompactionQueue, scanAndEnqueueUncompacted } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'mode-off';
    await seed(cortex, TEAM);

    const queue = new CompactionQueue();
    expect(scanAndEnqueueUncompacted(queue, [cortex])).toBe(0);
    expect(queue.getDepth(cortex)).toBe(0);
    expect((await rowOf(cortex, 'mine-1'))['compaction_status']).toBeNull();
  });

  it('an invalid mode enqueues nothing', async () => {
    setupThinkHome({ startupBackfill: 'mine' });
    const { CompactionQueue, scanAndEnqueueUncompacted } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'mode-invalid';
    await seed(cortex, TEAM);

    const queue = new CompactionQueue();
    expect(scanAndEnqueueUncompacted(queue, [cortex])).toBe(0);
  });

  it('startupBackfillCap bounds the pass, keeping the newest', async () => {
    setupThinkHome({ startupBackfillCap: 2 });
    const { CompactionQueue, scanAndEnqueueUncompacted } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'mode-cap';
    await seed(cortex, TEAM);

    const queue = new CompactionQueue();
    expect(scanAndEnqueueUncompacted(queue, [cortex])).toBe(2);
    expect(queue.isPending('mine-2', cortex)).toBe(true);
    expect(queue.isPending('bob-1', cortex)).toBe(true);
    expect(queue.isPending('mine-1', cortex)).toBe(false);
  });

  it('recovery of interrupted rows follows the mode', async () => {
    setupThinkHome();
    const { CompactionQueue, recoverInterruptedCompactions } = await import('../../../src/daemon/compaction/queue.js');
    const own = { author: 'me', peerId: 'peer-me' };
    const interrupted: Seed[] = [
      { id: 'mine-r', ts: '2026-11-01T00:00:00.000Z', status: 'running' },
      { id: 'alice-r', ts: '2026-11-02T00:00:00.000Z', author: 'alice', peer: 'peer-a', status: 'running' },
    ];

    await seed('recover-own', interrupted);
    const ownQueue = new CompactionQueue();
    recoverInterruptedCompactions(ownQueue, 'recover-own', { mode: 'own', own, cap: 100 });
    expect(ownQueue.isPending('mine-r', 'recover-own')).toBe(true);
    expect(ownQueue.isPending('alice-r', 'recover-own')).toBe(false);
    // Not re-queued, but no longer stuck `running` either.
    expect((await rowOf('recover-own', 'alice-r'))['compaction_status']).toBeNull();

    await seed('recover-off', interrupted);
    const offQueue = new CompactionQueue();
    recoverInterruptedCompactions(offQueue, 'recover-off', { mode: 'off', own, cap: 100 });
    expect(offQueue.getDepth('recover-off')).toBe(0);
    expect((await rowOf('recover-off', 'mine-r'))['compaction_status']).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Designated compactor
// ---------------------------------------------------------------------------

describe('designated compactor (#121)', () => {
  afterEach(teardown);

  it('does nothing unless this peer is designated', async () => {
    setupThinkHome();
    const { CompactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    const { runDesignatedPass, startDesignatedCompactor } = await import('../../../src/daemon/compaction/designated.js');
    await seed('designated-off', TEAM);

    const queue = new CompactionQueue();
    expect(runDesignatedPass(queue, 'designated-off')).toBe(0);
    expect(startDesignatedCompactor(queue, 'designated-off')).toBeNull();
    expect(queue.getDepth('designated-off')).toBe(0);
  });

  it('a designated peer enqueues every author\'s entries, even with startupBackfill "own", up to the cap', async () => {
    setupThinkHome({ designated: true, startupBackfill: 'own', startupBackfillCap: 4 });
    const { CompactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    const { runDesignatedPass } = await import('../../../src/daemon/compaction/designated.js');
    const cortex = 'designated-on';
    await seed(cortex, TEAM);

    const queue = new CompactionQueue();
    expect(runDesignatedPass(queue, cortex)).toBe(4);
    expect(queue.isPending('alice-1', cortex)).toBe(true);
    expect(queue.isPending('bob-1', cortex)).toBe(true);

    // The previous pass is still in the queue: the next pass adds nothing.
    expect(runDesignatedPass(queue, cortex)).toBe(0);
    expect(queue.getDepth(cortex)).toBe(4);
  });

  it('a designated peer with compaction disabled enqueues nothing', async () => {
    setupThinkHome({ designated: true, enabled: false });
    const { CompactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    const { runDesignatedPass } = await import('../../../src/daemon/compaction/designated.js');
    await seed('designated-disabled', TEAM);

    const queue = new CompactionQueue();
    expect(runDesignatedPass(queue, 'designated-disabled')).toBe(0);
  });

  it('starts a timer that can be stopped', async () => {
    setupThinkHome({ designated: true, designatedIntervalMinutes: 1 });
    const { CompactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    const { startDesignatedCompactor } = await import('../../../src/daemon/compaction/designated.js');
    const cortex = 'designated-timer';
    await seed(cortex, TEAM);

    vi.useFakeTimers();
    try {
      const queue = new CompactionQueue();
      const handle = startDesignatedCompactor(queue, cortex);
      expect(handle).not.toBeNull();
      expect(queue.getDepth(cortex)).toBe(0);
      vi.advanceTimersByTime(60_000);
      expect(queue.getDepth(cortex)).toBe(5);
      handle!.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// compaction_backfill_plan
// ---------------------------------------------------------------------------

describe('handleCompactionBackfillPlan (#121)', () => {
  afterEach(teardown);

  it('selects the oldest matching entries up to the limit and reports the rest', async () => {
    setupThinkHome();
    const { handleCompactionBackfillPlan } = await import('../../../src/daemon/compaction/handlers.js');
    const cortex = 'plan-select';
    await seed(cortex, [...TEAM, { id: 'not-indexed', ts: '2026-11-06T00:00:00.000Z', indexed: false }]);

    const plan = handleCompactionBackfillPlan({ cortex, limit: 3 });
    expect(plan.total_matching).toBe(6);
    expect(plan.entries.map((e) => e.id)).toEqual(['mine-1', 'alice-1', 'alice-2']);
    expect(plan.by_author).toEqual({ me: 1, alice: 2 });
    expect(plan.other_authors).toBe(2);
    expect(plan.not_indexed).toBe(1);
    expect(plan.limit).toBe(3);
    expect(plan.compaction_enabled).toBe(true);
    expect(plan.estimate).toBeUndefined();
  });

  it('defaults the limit to 100', async () => {
    setupThinkHome();
    const { handleCompactionBackfillPlan, BACKFILL_DEFAULT_LIMIT } = await import('../../../src/daemon/compaction/handlers.js');
    await seed('plan-default', TEAM);
    expect(handleCompactionBackfillPlan({ cortex: 'plan-default' }).limit).toBe(BACKFILL_DEFAULT_LIMIT);
    expect(BACKFILL_DEFAULT_LIMIT).toBe(100);
  });

  it('filters by since, until and author', async () => {
    setupThinkHome();
    const { handleCompactionBackfillPlan } = await import('../../../src/daemon/compaction/handlers.js');
    const cortex = 'plan-filter';
    await seed(cortex, TEAM);
    const ids = (params: Record<string, unknown>) =>
      handleCompactionBackfillPlan({ cortex, ...params }).entries.map((e) => e.id);

    expect(ids({ since: '2026-11-03' })).toEqual(['alice-2', 'bob-1', 'mine-2']);
    // A bare --until date includes that day.
    expect(ids({ until: '2026-11-02' })).toEqual(['mine-1', 'alice-1']);
    expect(ids({ since: '2026-11-02', until: '2026-11-04' })).toEqual(['alice-1', 'alice-2', 'bob-1']);
    expect(ids({ author: 'alice' })).toEqual(['alice-1', 'alice-2']);
  });

  it('rejects bad filters', async () => {
    setupThinkHome();
    const { handleCompactionBackfillPlan } = await import('../../../src/daemon/compaction/handlers.js');
    const cortex = 'plan-invalid';
    await seed(cortex, TEAM);

    expect(() => handleCompactionBackfillPlan({ cortex, since: 'soon' })).toThrow(/--since must be a date/);
    expect(() => handleCompactionBackfillPlan({ cortex, until: 'later' })).toThrow(/--until must be a date/);
    expect(() => handleCompactionBackfillPlan({ cortex, since: '2026-11-05', until: '2026-11-01T00:00:00Z' })).toThrow(/earlier than --until/);
    expect(() => handleCompactionBackfillPlan({ cortex, limit: 50_001 })).toThrow(/--limit must be an integer/);
    expect(() => handleCompactionBackfillPlan({ cortex: 'nope' })).toThrow(/not found/);
  });

  it('skips entries already finished or permanently skipped', async () => {
    setupThinkHome();
    const { handleCompactionBackfillPlan } = await import('../../../src/daemon/compaction/handlers.js');
    const cortex = 'plan-finished';
    await seed(cortex, [
      { id: 'pending', ts: '2026-11-01T00:00:00.000Z' },
      { id: 'done', ts: '2026-11-02T00:00:00.000Z', status: 'completed' },
      { id: 'skipped', ts: '2026-11-03T00:00:00.000Z', status: 'permanently_skipped' },
    ]);
    expect(handleCompactionBackfillPlan({ cortex }).entries.map((e) => e.id)).toEqual(['pending']);
  });

  it('estimate: counts what would reach the LLM, estimates tokens, calls no LLM and writes nothing', async () => {
    setupThinkHome();
    const { handleCompactionBackfillPlan } = await import('../../../src/daemon/compaction/handlers.js');
    const { compactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'plan-estimate';
    await seed(cortex, [
      { id: 'a', ts: '2026-11-01T00:00:00.000Z' },
      { id: 'b', ts: '2026-11-02T00:00:00.000Z' },
      // No embedding: the pipeline has no candidates for it, so no LLM call.
      { id: 'no-embedding', ts: '2026-11-03T00:00:00.000Z', embedded: false },
    ]);
    const l1Before = readFileSync(join(thinkHome, 'repo', cortex, '000001.jsonl'), 'utf-8');

    const plan = handleCompactionBackfillPlan({ cortex, estimate: true });
    expect(plan.estimate).toBeDefined();
    const est = plan.estimate!;
    expect(est.would_compact).toBe(2);
    expect(est.triage_skipped).toBe(0);
    expect(est.no_candidates).toBe(1);
    expect(est.max_output_tokens).toBe(1200);
    expect(est.input_tokens).toBeGreaterThan(100);
    expect(est.provider).toBe('anthropic (claude-haiku-4-5)');

    // Nothing happened.
    expect(runCompactionMock).not.toHaveBeenCalled();
    expect(compactionQueue.getDepth(cortex)).toBe(0);
    expect(await countRows(cortex, 'compaction_links')).toBe(0);
    expect(await countRows(cortex, 'l1_outbox')).toBe(0);
    expect(await countRows(cortex, 'supersession_proposals')).toBe(0);
    expect(await countRows(cortex, 'memories')).toBe(3);
    for (const id of ['a', 'b', 'no-embedding']) {
      expect((await rowOf(cortex, id))['compaction_status']).toBeNull();
    }
    expect(readFileSync(join(thinkHome, 'repo', cortex, '000001.jsonl'), 'utf-8')).toBe(l1Before);
    expect(readdirSync(join(thinkHome, 'repo', cortex))).toEqual(['000001.jsonl']);
  });

  it('reports when compaction is disabled', async () => {
    setupThinkHome({ enabled: false });
    const { handleCompactionBackfillPlan } = await import('../../../src/daemon/compaction/handlers.js');
    await seed('plan-disabled', TEAM);
    expect(handleCompactionBackfillPlan({ cortex: 'plan-disabled' }).compaction_enabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// compaction_run_one
// ---------------------------------------------------------------------------

describe('handleCompactionRunOne (#121)', () => {
  afterEach(teardown);

  const PAIR: Seed[] = [
    { id: 'older', ts: '2026-10-01T00:00:00.000Z', content: 'storage is indexedDb' },
    { id: 'entry', ts: '2026-11-01T00:00:00.000Z', content: 'storage moved to sqlite' },
    { id: 'newer', ts: '2026-11-20T00:00:00.000Z', content: 'storage moved to postgres' },
  ];

  it('validates its params', async () => {
    setupThinkHome();
    const { handleCompactionRunOne } = await import('../../../src/daemon/compaction/handlers.js');
    await seed('run-invalid', PAIR);
    await expect(handleCompactionRunOne({ cortex: 'run-invalid' })).rejects.toThrow(/invalid field 'id'/);
    await expect(handleCompactionRunOne({ id: 'entry' })).rejects.toThrow(/invalid field 'cortex'/);
    await expect(handleCompactionRunOne({ cortex: 'missing', id: 'entry' })).rejects.toThrow(/not found/);
  });

  it('reports an entry that is not in the index without calling the LLM', async () => {
    setupThinkHome();
    const { handleCompactionRunOne } = await import('../../../src/daemon/compaction/handlers.js');
    await seed('run-missing', PAIR);
    expect(await handleCompactionRunOne({ cortex: 'run-missing', id: 'ghost' })).toEqual({ result: 'not-found' });
    expect(runCompactionMock).not.toHaveBeenCalled();
  });

  it('returns disabled, and leaves the entry pending, while compaction is off', async () => {
    setupThinkHome({ enabled: false });
    const { handleCompactionRunOne } = await import('../../../src/daemon/compaction/handlers.js');
    await seed('run-disabled', PAIR);
    expect(await handleCompactionRunOne({ cortex: 'run-disabled', id: 'entry' })).toEqual({ result: 'disabled' });
    expect((await rowOf('run-disabled', 'entry'))['compaction_status']).toBeNull();
    expect(runCompactionMock).not.toHaveBeenCalled();
  });

  it('classifies a failure and only marks the entry skipped for a content fault', async () => {
    setupThinkHome();
    const { handleCompactionRunOne } = await import('../../../src/daemon/compaction/handlers.js');
    const { prepareCompaction } = await import('../../../src/daemon/compaction/queue.js');
    const { LlmSkippedError } = await import('../../../src/lib/llm/client.js');
    const cortex = 'run-failures';
    await seed(cortex, PAIR);
    // These cases need the entry to reach the LLM call.
    expect(prepareCompaction('entry', cortex).state).toBe('ready');

    runCompactionMock.mockRejectedValueOnce(new LlmSkippedError("can't reach your LLM server", 'unavailable'));
    expect(await handleCompactionRunOne({ cortex, id: 'entry' })).toMatchObject({ result: 'failed', failure: 'outage' });
    expect((await rowOf(cortex, 'entry'))['compaction_status']).toBeNull();

    runCompactionMock.mockRejectedValueOnce(new Error('HTTP 400'));
    expect(await handleCompactionRunOne({ cortex, id: 'entry' })).toMatchObject({ result: 'failed', failure: 'transient' });
    expect((await rowOf(cortex, 'entry'))['compaction_status']).toBeNull();

    runCompactionMock.mockResolvedValueOnce({ status: 'response_invalid' });
    expect(await handleCompactionRunOne({ cortex, id: 'entry' })).toMatchObject({ result: 'failed', failure: 'content' });
    const row = await rowOf(cortex, 'entry');
    expect(row['compaction_status']).toBe('permanently_skipped');
    expect(row['compaction_skip_reason']).toBe('content-fault');
  });

  it('compacts, applies an older supersession, and refuses to supersede a newer entry', async () => {
    setupThinkHome();
    const { handleCompactionRunOne } = await import('../../../src/daemon/compaction/handlers.js');
    const { prepareCompaction } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'run-apply';
    await seed(cortex, PAIR);
    expect(prepareCompaction('entry', cortex).state).toBe('ready');

    runCompactionMock.mockResolvedValueOnce({
      status: 'ok',
      compacted_text: 'storage: sqlite (was indexedDb)',
      supersedes: ['older', 'newer'],
      topics: ['storage'],
    });
    const result = await handleCompactionRunOne({ cortex, id: 'entry' });
    expect(result).toMatchObject({ result: 'compacted', supersedesApplied: 1, supersedesProposed: 0 });

    // The older entry is hidden; the newer one is not, whatever the model said.
    expect((await rowOf(cortex, 'older'))['superseded_at']).not.toBeNull();
    expect((await rowOf(cortex, 'newer'))['superseded_at']).toBeNull();
    expect((await rowOf(cortex, 'entry'))['compaction_status']).toBe('completed');
    expect(await countRows(cortex, 'compaction_links')).toBe(1);

    // A second call does not compact it again.
    expect(await handleCompactionRunOne({ cortex, id: 'entry' })).toEqual({ result: 'already-compacted' });
    expect(runCompactionMock).toHaveBeenCalledTimes(1);
  });

  it('apply_supersedes: false records proposals and hides nothing', async () => {
    setupThinkHome();
    const { handleCompactionRunOne } = await import('../../../src/daemon/compaction/handlers.js');
    const { prepareCompaction } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'run-review';
    await seed(cortex, PAIR);
    expect(prepareCompaction('entry', cortex).state).toBe('ready');

    runCompactionMock.mockResolvedValueOnce({
      status: 'ok',
      compacted_text: 'storage: sqlite (was indexedDb)',
      supersedes: ['older'],
      topics: ['storage'],
    });
    const result = await handleCompactionRunOne({ cortex, id: 'entry', apply_supersedes: false });
    expect(result).toMatchObject({ result: 'compacted', supersedesApplied: 0, supersedesProposed: 1 });
    expect((await rowOf(cortex, 'older'))['superseded_at']).toBeNull();
    expect(await countRows(cortex, 'supersession_proposals')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// compaction.supersedes
// ---------------------------------------------------------------------------

describe('compaction.supersedes (#133)', () => {
  afterEach(teardown);

  const PAIR: Seed[] = [
    { id: 'older', ts: '2026-10-01T00:00:00.000Z', content: 'storage is indexedDb' },
    { id: 'entry', ts: '2026-11-01T00:00:00.000Z', content: 'storage moved to sqlite' },
  ];
  const proposesOlder = () => runCompactionMock.mockResolvedValueOnce({
    status: 'ok',
    compacted_text: 'storage: sqlite (was indexedDb)',
    supersedes: ['older'],
    topics: ['storage'],
  });

  /** The path `think sync` takes: the entry is enqueued and the worker compacts it. */
  async function compactAtWriteTime(cortex: string): Promise<void> {
    const { CompactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    await seed(cortex, PAIR);
    proposesOlder();
    const queue = new CompactionQueue();
    queue.enqueue('entry', cortex);
    queue.start();
    await vi.waitFor(async () => {
      expect((await rowOf(cortex, 'entry'))['compaction_status']).toBe('completed');
    });
    // The compacted entry is written whatever the mode.
    expect(await countRows(cortex, 'compaction_links')).toBe(1);
  }

  it('default: a write-time compaction hides the entry it supersedes', async () => {
    setupThinkHome();
    await compactAtWriteTime('sup-default');
    expect((await rowOf('sup-default', 'older'))['superseded_at']).not.toBeNull();
    expect(await countRows('sup-default', 'supersession_proposals')).toBe(0);
  });

  it('off: a write-time compaction hides nothing and records nothing', async () => {
    setupThinkHome({ supersedes: 'off' });
    await compactAtWriteTime('sup-off');
    expect((await rowOf('sup-off', 'older'))['superseded_at']).toBeNull();
    expect(await countRows('sup-off', 'supersession_proposals')).toBe(0);
  });

  it('hold: a write-time compaction hides nothing and records the proposal', async () => {
    setupThinkHome({ supersedes: 'hold' });
    await compactAtWriteTime('sup-hold');
    expect((await rowOf('sup-hold', 'older'))['superseded_at']).toBeNull();
    expect(await countRows('sup-hold', 'supersession_proposals')).toBe(1);
  });

  it('an unrecognised value hides nothing', async () => {
    setupThinkHome({ supersedes: 'none' });
    await compactAtWriteTime('sup-bad');
    expect((await rowOf('sup-bad', 'older'))['superseded_at']).toBeNull();
    expect(await countRows('sup-bad', 'supersession_proposals')).toBe(1);
  });

  it('a backfill follows the setting, and reports it in the plan', async () => {
    setupThinkHome({ supersedes: 'off' });
    const { handleCompactionBackfillPlan, handleCompactionRunOne } = await import('../../../src/daemon/compaction/handlers.js');
    const cortex = 'sup-backfill';
    await seed(cortex, PAIR);
    expect((await handleCompactionBackfillPlan({ cortex })).supersedes).toBe('off');

    proposesOlder();
    const result = await handleCompactionRunOne({ cortex, id: 'entry', apply_supersedes: true });
    expect(result).toMatchObject({ result: 'compacted', supersedesApplied: 0, supersedesProposed: 0 });
    expect((await rowOf(cortex, 'older'))['superseded_at']).toBeNull();
    expect(await countRows(cortex, 'supersession_proposals')).toBe(0);
  });

  it('--no-apply-supersedes still records proposals when the setting is off', async () => {
    setupThinkHome({ supersedes: 'off' });
    const { handleCompactionRunOne } = await import('../../../src/daemon/compaction/handlers.js');
    const cortex = 'sup-explicit';
    await seed(cortex, PAIR);
    proposesOlder();
    const result = await handleCompactionRunOne({ cortex, id: 'entry', apply_supersedes: false });
    expect(result).toMatchObject({ result: 'compacted', supersedesApplied: 0, supersedesProposed: 1 });
    expect((await rowOf(cortex, 'older'))['superseded_at']).toBeNull();
  });
});

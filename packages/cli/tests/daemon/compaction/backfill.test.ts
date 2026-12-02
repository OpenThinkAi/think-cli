/**
 * think-cli#121 — controlled backfill.
 *
 * Coverage:
 *  - resolveBackfillConfig: defaults, valid values, and that an invalid
 *    `startupBackfill` reads as "off", never "all" (shown by team show; the
 *    daemon no longer acts on it, AGT-2853).
 *  - retiredBackfillKeysSet: names the backfill keys that no longer do
 *    anything.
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

// ---------------------------------------------------------------------------
// resolveBackfillConfig
// ---------------------------------------------------------------------------

describe('resolveBackfillConfig (#121)', () => {
  it('defaults to all', async () => {
    const { resolveBackfillConfig } = await import('../../../src/lib/compaction-config.js');
    expect(resolveBackfillConfig(undefined)).toEqual({ mode: 'all' });
    expect(resolveBackfillConfig({ enabled: true })).toEqual({ mode: 'all' });
  });

  it('takes a team default only when the local key is absent (#123)', async () => {
    const { resolveBackfillConfig } = await import('../../../src/lib/compaction-config.js');
    expect(resolveBackfillConfig(undefined, 'own')).toEqual({ mode: 'own' });
    expect(resolveBackfillConfig({ startupBackfill: 'all' }, 'off')).toEqual({ mode: 'all' });
    // An invalid local value reads as off; the team default does not paper over it.
    expect(resolveBackfillConfig({ startupBackfill: 'everyone' as never }, 'all')).toEqual({ mode: 'off' });
  });

  it('accepts each valid value, and an unrecognised one reads as OFF, never all', async () => {
    const { resolveBackfillConfig } = await import('../../../src/lib/compaction-config.js');
    for (const mode of ['own', 'all', 'off'] as const) {
      expect(resolveBackfillConfig({ startupBackfill: mode })).toEqual({ mode });
    }
    for (const bad of ['mine', 'ALL', '', true, 1, null]) {
      expect(resolveBackfillConfig({ startupBackfill: bad as never }).mode).toBe('off');
    }
  });
});

describe('retiredBackfillKeysSet (AGT-2853)', () => {
  it('names the backfill keys that are set, whatever their value, and nothing else', async () => {
    const { retiredBackfillKeysSet } = await import('../../../src/lib/compaction-config.js');
    expect(retiredBackfillKeysSet(undefined)).toEqual([]);
    expect(retiredBackfillKeysSet({ enabled: true, supersedes: 'off' })).toEqual([]);
    expect(retiredBackfillKeysSet({
      designatedIntervalMinutes: 1.5,
      designated: true,
      startupBackfillCap: 25,
      startupBackfill: 'own',
    })).toEqual(['startupBackfill', 'startupBackfillCap', 'designated', 'designatedIntervalMinutes']);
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
// A cortex several authors write to
// ---------------------------------------------------------------------------

const TEAM: Seed[] = [
  { id: 'mine-1', ts: '2026-11-01T00:00:00.000Z' },
  { id: 'alice-1', ts: '2026-11-02T00:00:00.000Z', author: 'alice', peer: 'peer-a' },
  { id: 'alice-2', ts: '2026-11-03T00:00:00.000Z', author: 'alice', peer: 'peer-a' },
  { id: 'bob-1', ts: '2026-11-04T00:00:00.000Z', author: 'bob', peer: 'peer-b' },
  { id: 'mine-2', ts: '2026-11-05T00:00:00.000Z' },
];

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

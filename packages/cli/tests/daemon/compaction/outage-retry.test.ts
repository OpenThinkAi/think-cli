/**
 * think-cli#120 — a provider outage must not strand entries.
 *
 * Coverage:
 *  - classifyCompactionError: which errors are an outage, a config gap, a
 *    content fault, or transient.
 *  - Queue: an outage defers the job (status `deferred`, no retry budget
 *    spent, queue held with a growing backoff) and resumes when the provider
 *    answers; a config gap leaves the entry pending; skip reasons are stored;
 *    `enqueue` is idempotent.
 *  - Startup recovery: stale `running` / `deferred` / `queued` rows are
 *    cleared and the interrupted ones re-queued.
 *  - `compaction_retry` RPC: dry run writes nothing, filters select, a real
 *    run re-queues, and it refuses while compaction is disabled.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MOCK_EMBEDDING = Float32Array.from({ length: 384 }, (_, i) => i / 384);

vi.mock('@huggingface/transformers', () => ({
  pipeline: vi.fn().mockResolvedValue(
    vi.fn().mockResolvedValue({ data: MOCK_EMBEDDING }),
  ),
}));

let thinkHome: string;

function setupThinkHome(config: Record<string, unknown> = {}): void {
  thinkHome = mkdtempSync(join(tmpdir(), 'think-outage-test-'));
  process.env.THINK_HOME = thinkHome;
  const configDir = join(thinkHome, 'config');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({ peerId: 'test-peer', cortex: { author: 'tester' }, ...config }) + '\n',
    { mode: 0o600 },
  );
}

function teardownThinkHome(): void {
  delete process.env.THINK_HOME;
  rmSync(thinkHome, { recursive: true, force: true });
}

async function insertMemory(
  cortex: string,
  id: string,
  fields: { ts?: string; author?: string; status?: string | null; reason?: string | null } = {},
): Promise<void> {
  const { getCortexDb } = await import('../../../src/db/engrams.js');
  const ts = fields.ts ?? '2026-11-01T00:00:00.000Z';
  const db = getCortexDb(cortex);
  db.prepare(`
    INSERT INTO memories
      (id, ts, author, content, source_ids, created_at, deleted_at, sync_version, origin_peer_id,
       kind, compaction_status, compaction_skip_reason)
    VALUES (?, ?, ?, ?, '[]', ?, NULL, 1, 'peer', 'memory', ?, ?)
  `).run(id, ts, fields.author ?? 'tester', `content of ${id}`, ts, fields.status ?? null, fields.reason ?? null);
}

async function statusOf(cortex: string, id: string): Promise<{ status: string | null; reason: string | null }> {
  const { getCortexDb } = await import('../../../src/db/engrams.js');
  const row = getCortexDb(cortex)
    .prepare('SELECT compaction_status AS status, compaction_skip_reason AS reason FROM memories WHERE id = ?')
    .get(id) as { status: string | null; reason: string | null };
  return row;
}

/** Let queued microtasks and immediate timers run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

// ---------------------------------------------------------------------------
// classifyCompactionError
// ---------------------------------------------------------------------------

describe('classifyCompactionError', () => {
  it('treats an unreachable provider as an outage, whichever layer reports it', async () => {
    const { classifyCompactionError } = await import('../../../src/daemon/compaction/failure.js');
    const { LlmSkippedError, LlmUnavailableError } = await import('../../../src/lib/llm/client.js');

    expect(classifyCompactionError(new LlmUnavailableError('down', 'http://localhost:8000'))).toBe('outage');
    expect(classifyCompactionError(new LlmSkippedError("can't reach your LLM server", 'unavailable'))).toBe('outage');
    expect(classifyCompactionError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))).toBe('outage');
    expect(classifyCompactionError(Object.assign(new Error('dns'), { code: 'ENOTFOUND' }))).toBe('outage');
    expect(classifyCompactionError(Object.assign(new Error('x'), { name: 'APIConnectionError' }))).toBe('outage');
  });

  it('treats 5xx and 429 as an outage, 401/403/404 as a config gap, and other statuses as transient', async () => {
    const { classifyCompactionError } = await import('../../../src/daemon/compaction/failure.js');
    for (const status of [500, 502, 503, 529, 429]) {
      expect(classifyCompactionError(Object.assign(new Error('http'), { status }))).toBe('outage');
    }
    for (const status of [408, 422]) {
      expect(classifyCompactionError(Object.assign(new Error('http'), { status }))).toBe('transient');
    }
    // A 400 is the request being refused as invalid: every entry would get the
    // same answer, so it is configuration (pending), never a skipped entry.
    const forced = '400 invalid_request_error: tool_choice: type "tool" and "any" are not supported for this model.';
    expect(classifyCompactionError(Object.assign(new Error(forced), { status: 400 }))).toBe('config');
    expect(classifyCompactionError(Object.assign(new Error('400 temperature is not supported'), { status: 400 }))).toBe('config');
    // ...unless it is about the size of this one entry's request.
    expect(classifyCompactionError(Object.assign(new Error('400 prompt is too long: 210000 tokens > 200000 maximum'), { status: 400 }))).toBe('content');
    // A rejected key or an unknown model fails every entry alike: a config
    // gap, so the entry stays pending and is never skipped for it.
    for (const status of [401, 403, 404]) {
      expect(classifyCompactionError(Object.assign(new Error('http'), { status }))).toBe('config');
    }
  });

  it('treats missing consent or provider configuration as a config gap', async () => {
    const { classifyCompactionError } = await import('../../../src/daemon/compaction/failure.js');
    const { LlmSkippedError } = await import('../../../src/lib/llm/client.js');
    const { LlmConsentError } = await import('../../../src/lib/llm-consent.js');

    expect(classifyCompactionError(new LlmConsentError('no consent'))).toBe('config');
    expect(classifyCompactionError(new LlmSkippedError('no consent', 'consent'))).toBe('config');
    expect(classifyCompactionError(new LlmSkippedError('no provider', 'config'))).toBe('config');
  });

  it('treats an unusable response or an oversized task as a content fault', async () => {
    const { classifyCompactionError, PermanentCompactionFailure } = await import('../../../src/daemon/compaction/failure.js');
    const { LlmSkippedError, LlmContextOverflowError } = await import('../../../src/lib/llm/client.js');

    expect(classifyCompactionError(new PermanentCompactionFailure('response_invalid'))).toBe('content');
    expect(classifyCompactionError(new LlmSkippedError('too big', 'too-large'))).toBe('content');
    expect(classifyCompactionError(new LlmContextOverflowError('too big'))).toBe('content');
  });

  it('treats a timeout against a reachable server, and anything unknown, as transient', async () => {
    const { classifyCompactionError } = await import('../../../src/daemon/compaction/failure.js');
    const { LlmSkippedError } = await import('../../../src/lib/llm/client.js');

    expect(classifyCompactionError(new LlmSkippedError('slow', 'timeout'))).toBe('transient');
    expect(classifyCompactionError(new LlmSkippedError('no reason given'))).toBe('transient');
    expect(classifyCompactionError(Object.assign(new Error('x'), { name: 'APIConnectionTimeoutError' }))).toBe('transient');
    expect(classifyCompactionError(new Error('something else'))).toBe('transient');
    expect(classifyCompactionError('a string')).toBe('transient');
  });
});

describe('router skip reasons', () => {
  it('tags the unreachable-server skip so the queue can tell it from a timeout', async () => {
    const { RegistryLlmClient, resolveRegistry } = await import('../../../src/lib/llm/router.js');
    const { LlmSkippedError, LlmUnavailableError, LlmTimeoutError } = await import('../../../src/lib/llm/client.js');

    const llm = { default: 'box', providers: { box: { kind: 'openai' as const, endpoint: 'http://127.0.0.1:9', model: 'm' } } };
    const registry = resolveRegistry(llm);
    const request = { system: 's', messages: [{ role: 'user' as const, content: 'hi' }], maxTokens: 10 };

    const skipFor = async (thrown: Error): Promise<unknown> => {
      const client = new RegistryLlmClient({
        operation: 'compaction',
        registry,
        llm,
        clientFor: () => ({ name: 'box', complete: async () => { throw thrown; } }),
      });
      return client.complete(request).catch((e: unknown) => e);
    };

    const unavailable = await skipFor(new LlmUnavailableError('refused', 'http://127.0.0.1:9'));
    expect(unavailable).toBeInstanceOf(LlmSkippedError);
    expect((unavailable as InstanceType<typeof LlmSkippedError>).reason).toBe('unavailable');

    const timeout = await skipFor(new LlmTimeoutError('slow', 'http://127.0.0.1:9', 1000));
    expect((timeout as InstanceType<typeof LlmSkippedError>).reason).toBe('timeout');
  });
});

// ---------------------------------------------------------------------------
// Queue behaviour
// ---------------------------------------------------------------------------

describe('CompactionQueue outage handling (#120)', () => {
  beforeEach(() => setupThinkHome());
  afterEach(() => {
    vi.clearAllMocks();
    teardownThinkHome();
  });

  it('defers on an outage without spending retries, holds the queue, and resumes when the provider answers', async () => {
    const { CompactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    const { LlmSkippedError } = await import('../../../src/lib/llm/client.js');
    const cortex = 'outage-test';
    await insertMemory(cortex, 'a');
    await insertMemory(cortex, 'b');

    const queue = new CompactionQueue();
    const calls: string[] = [];
    let outagesLeft = 6; // more than MAX_RETRIES + 1: a budget would have run out
    queue._setPipelineForTest(async (job) => {
      calls.push(job.entry_id);
      if (outagesLeft > 0) {
        outagesLeft -= 1;
        throw new LlmSkippedError("can't reach your LLM server", 'unavailable');
      }
    });

    const waits: number[] = [];
    const statusesDuringOutage: Array<string | null> = [];
    queue._setSleepForTest(async (ms) => {
      waits.push(ms);
      statusesDuringOutage.push((await statusOf(cortex, 'a')).status);
      // While the provider is down nothing behind the head job is attempted.
      expect(calls.every((id) => id === 'a')).toBe(true);
      expect(queue.getDepth(cortex)).toBe(2);
    });

    queue.enqueue('a', cortex);
    queue.enqueue('b', cortex);
    queue.start();
    await settle();
    await settle();

    // Six outages → six waits, doubling from 30s and capped at 15 minutes.
    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 900_000]);
    expect(statusesDuringOutage.every((s) => s === 'deferred')).toBe(true);

    // Once the provider answered, both jobs completed; nothing was skipped.
    expect(await statusOf(cortex, 'a')).toEqual({ status: 'completed', reason: null });
    expect(await statusOf(cortex, 'b')).toEqual({ status: 'completed', reason: null });
    expect(queue.getDepth(cortex)).toBe(0);
    expect(calls).toEqual(['a', 'a', 'a', 'a', 'a', 'a', 'a', 'b']);
  });

  it('resets the outage backoff after a job gets through', async () => {
    const { CompactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    const { LlmUnavailableError } = await import('../../../src/lib/llm/client.js');
    const cortex = 'outage-reset-test';
    await insertMemory(cortex, 'a');
    await insertMemory(cortex, 'b');

    const queue = new CompactionQueue();
    const failOnce = new Set(['a', 'b']);
    queue._setPipelineForTest(async (job) => {
      if (failOnce.delete(job.entry_id)) throw new LlmUnavailableError('refused', 'http://localhost:1');
    });
    const waits: number[] = [];
    queue._setSleepForTest(async (ms) => { waits.push(ms); });

    queue.enqueue('a', cortex);
    queue.enqueue('b', cortex);
    queue.start();
    await settle();

    // Each outage followed a success, so each wait starts again from the base.
    expect(waits).toEqual([30_000, 30_000]);
  });

  it('leaves the entry pending when consent or provider config is missing', async () => {
    const { CompactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    const { LlmConsentError } = await import('../../../src/lib/llm-consent.js');
    const cortex = 'config-gap-test';
    await insertMemory(cortex, 'a');

    const queue = new CompactionQueue();
    let calls = 0;
    queue._setPipelineForTest(async () => {
      calls += 1;
      throw new LlmConsentError('no consent');
    });
    queue.enqueue('a', cortex);
    queue.start();
    await settle();

    expect(calls).toBe(1);
    // Not `running` (the old behaviour left it there for good), not skipped.
    expect(await statusOf(cortex, 'a')).toEqual({ status: null, reason: null });
    expect(queue.getDepth(cortex)).toBe(0);
  });

  it('records why an entry was permanently skipped', async () => {
    const { CompactionQueue, PermanentCompactionFailure } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'skip-reason-test';
    await insertMemory(cortex, 'content');
    await insertMemory(cortex, 'transient');

    const queue = new CompactionQueue();
    queue._setSleepForTest(async () => {});
    queue._setPipelineForTest(async (job) => {
      if (job.entry_id === 'content') throw new PermanentCompactionFailure('response_invalid');
      throw new Error('HTTP 400 every time');
    });
    queue.enqueue('content', cortex);
    queue.enqueue('transient', cortex);
    queue.start();
    await settle();

    expect(await statusOf(cortex, 'content')).toEqual({ status: 'permanently_skipped', reason: 'content-fault' });
    expect(await statusOf(cortex, 'transient')).toEqual({ status: 'permanently_skipped', reason: 'retries-exhausted' });
  });

  it('enqueue is idempotent while the entry is pending, and accepts it again afterwards', async () => {
    const { CompactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'dedupe-test';
    await insertMemory(cortex, 'a');

    const queue = new CompactionQueue();
    let calls = 0;
    queue._setPipelineForTest(async () => { calls += 1; });

    expect(queue.enqueue('a', cortex)).toBe(true);
    expect(queue.enqueue('a', cortex)).toBe(false);
    expect(queue.getDepth(cortex)).toBe(1);
    expect(queue.isPending('a', cortex)).toBe(true);

    queue.start();
    await settle();
    expect(calls).toBe(1);
    expect(queue.isPending('a', cortex)).toBe(false);
    expect(queue.enqueue('a', cortex)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Startup recovery
// ---------------------------------------------------------------------------

describe('recoverInterruptedCompactions (#120)', () => {
  beforeEach(() => setupThinkHome());
  afterEach(() => {
    vi.clearAllMocks();
    teardownThinkHome();
  });

  it('clears stale running, deferred and queued rows and re-queues the interrupted ones', async () => {
    const { CompactionQueue, recoverInterruptedCompactions } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'recover-test';
    await insertMemory(cortex, 'was-running', { status: 'running' });
    await insertMemory(cortex, 'was-deferred', { status: 'deferred' });
    await insertMemory(cortex, 'was-queued', { status: 'queued' });
    await insertMemory(cortex, 'done', { status: 'completed' });
    await insertMemory(cortex, 'skipped', { status: 'permanently_skipped', reason: 'content-fault' });

    const queue = new CompactionQueue(); // not started: statuses stay as recovery left them
    recoverInterruptedCompactions(queue, cortex);

    // In progress when the daemon stopped → back in the queue.
    expect((await statusOf(cortex, 'was-running')).status).toBe('queued');
    expect((await statusOf(cortex, 'was-deferred')).status).toBe('queued');
    expect(queue.isPending('was-running', cortex)).toBe(true);
    expect(queue.isPending('was-deferred', cortex)).toBe(true);
    // Merely queued → pending again, for the startup scan to pick up.
    expect((await statusOf(cortex, 'was-queued')).status).toBeNull();
    expect(queue.isPending('was-queued', cortex)).toBe(false);
    // Finished states are untouched.
    expect(await statusOf(cortex, 'done')).toEqual({ status: 'completed', reason: null });
    expect(await statusOf(cortex, 'skipped')).toEqual({ status: 'permanently_skipped', reason: 'content-fault' });
    expect(queue.getDepth(cortex)).toBe(2);
  });

  it('re-queues at most the cap and leaves the rest pending, not stuck', async () => {
    const { CompactionQueue, recoverInterruptedCompactions } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'recover-cap-test';
    // What an index looks like after months of compactions refused for lack
    // of consent, each of which used to leave its row `running`.
    const ids = ['r1', 'r2', 'r3', 'r4', 'r5'];
    for (const [i, id] of ids.entries()) {
      await insertMemory(cortex, id, { status: 'running', ts: `2026-11-0${i + 1}T00:00:00.000Z` });
    }

    const queue = new CompactionQueue();
    recoverInterruptedCompactions(queue, cortex, { mode: 'all', own: { author: null, peerId: null }, cap: 2 });

    expect(queue.getDepth(cortex)).toBe(2);
    const statuses = await Promise.all(ids.map(async (id) => (await statusOf(cortex, id)).status));
    // Newest first: r5 and r4 are re-queued, the older three are pending.
    expect(statuses).toEqual([null, null, null, 'queued', 'queued']);
  });

  it('does nothing when no row is stale', async () => {
    const { CompactionQueue, recoverInterruptedCompactions, resetInterruptedCompactions } =
      await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'recover-clean-test';
    await insertMemory(cortex, 'done', { status: 'completed' });

    const queue = new CompactionQueue();
    recoverInterruptedCompactions(queue, cortex);
    expect(queue.getDepth(cortex)).toBe(0);
    expect(resetInterruptedCompactions(cortex)).toEqual({ running: 0, deferred: 0, queued: 0, interruptedIds: [] });
  });
});

// ---------------------------------------------------------------------------
// compaction_retry RPC
// ---------------------------------------------------------------------------

describe('handleCompactionRetry (#120)', () => {
  afterEach(() => {
    vi.clearAllMocks();
    teardownThinkHome();
  });

  async function seed(cortex: string): Promise<void> {
    await insertMemory(cortex, 'old-transport', { ts: '2026-08-01T00:00:00.000Z', author: 'alice', status: 'permanently_skipped', reason: 'retries-exhausted' });
    await insertMemory(cortex, 'new-transport', { ts: '2026-11-10T00:00:00.000Z', author: 'bob', status: 'permanently_skipped', reason: 'retries-exhausted' });
    await insertMemory(cortex, 'content', { ts: '2026-11-11T00:00:00.000Z', author: 'alice', status: 'permanently_skipped', reason: 'content-fault' });
    await insertMemory(cortex, 'legacy', { ts: '2026-11-12T00:00:00.000Z', author: 'alice', status: 'permanently_skipped', reason: null });
    await insertMemory(cortex, 'fine', { ts: '2026-11-13T00:00:00.000Z', author: 'alice', status: 'completed' });
  }

  it('dry run counts by reason and changes nothing', async () => {
    setupThinkHome();
    const { handleCompactionRetry } = await import('../../../src/daemon/compaction/handlers.js');
    const { compactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'retry-dry-test';
    await seed(cortex);

    const result = handleCompactionRetry({ cortex, dry_run: true });
    expect(result).toEqual({
      matched: 4,
      by_reason: { 'retries-exhausted': 2, 'content-fault': 1, unrecorded: 1 },
      requeued: 0,
      over_limit: 0,
      dry_run: true,
    });
    for (const id of ['old-transport', 'new-transport', 'content', 'legacy']) {
      expect((await statusOf(cortex, id)).status).toBe('permanently_skipped');
    }
    expect(compactionQueue.getDepth(cortex)).toBe(0);
  });

  it('filters by reason, author and since', async () => {
    setupThinkHome();
    const { handleCompactionRetry } = await import('../../../src/daemon/compaction/handlers.js');
    const cortex = 'retry-filter-test';
    await seed(cortex);

    expect(handleCompactionRetry({ cortex, dry_run: true, reason: 'retries-exhausted' }).matched).toBe(2);
    expect(handleCompactionRetry({ cortex, dry_run: true, reason: 'content-fault' }).matched).toBe(1);
    expect(handleCompactionRetry({ cortex, dry_run: true, reason: 'unrecorded' }).matched).toBe(1);
    expect(handleCompactionRetry({ cortex, dry_run: true, author: 'alice' }).matched).toBe(3);
    expect(handleCompactionRetry({ cortex, dry_run: true, since: '2026-11-01' }).matched).toBe(3);
    expect(handleCompactionRetry({ cortex, dry_run: true, since: '2026-11-01', reason: 'retries-exhausted', author: 'bob' }).matched).toBe(1);
  });

  it('re-queues only the matching entries, oldest first, up to the limit', async () => {
    setupThinkHome();
    const { handleCompactionRetry } = await import('../../../src/daemon/compaction/handlers.js');
    const { compactionQueue } = await import('../../../src/daemon/compaction/queue.js');
    const cortex = 'retry-run-test';
    await seed(cortex);

    const result = handleCompactionRetry({ cortex, reason: 'retries-exhausted', limit: 1 });
    expect(result.matched).toBe(2);
    expect(result.requeued).toBe(1);
    expect(result.over_limit).toBe(1);

    // The oldest matching entry is queued with its reason cleared.
    expect(await statusOf(cortex, 'old-transport')).toEqual({ status: 'queued', reason: null });
    expect(compactionQueue.isPending('old-transport', cortex)).toBe(true);
    // Everything else is untouched, including the content fault.
    expect((await statusOf(cortex, 'new-transport')).status).toBe('permanently_skipped');
    expect(await statusOf(cortex, 'content')).toEqual({ status: 'permanently_skipped', reason: 'content-fault' });
    expect((await statusOf(cortex, 'fine')).status).toBe('completed');
  });

  it('rejects an unknown reason, a bad date and a bad limit', async () => {
    setupThinkHome();
    const { handleCompactionRetry } = await import('../../../src/daemon/compaction/handlers.js');
    const cortex = 'retry-invalid-test';
    await seed(cortex);

    expect(() => handleCompactionRetry({ cortex, reason: 'network' })).toThrow(/--reason must be one of/);
    expect(() => handleCompactionRetry({ cortex, since: 'last week' })).toThrow(/--since must be a date/);
    expect(() => handleCompactionRetry({ cortex, limit: 0 })).toThrow(/--limit must be an integer/);
    expect(() => handleCompactionRetry({ cortex: 'no-such-cortex' })).toThrow(/not found/);
    expect(() => handleCompactionRetry({})).toThrow(/invalid field 'cortex'/);
  });

  it('refuses a real run while compaction is disabled, but still counts on a dry run', async () => {
    setupThinkHome({ compaction: { enabled: false } });
    const { handleCompactionRetry } = await import('../../../src/daemon/compaction/handlers.js');
    const cortex = 'retry-disabled-test';
    await seed(cortex);

    expect(() => handleCompactionRetry({ cortex })).toThrow(/compaction is disabled/);
    expect((await statusOf(cortex, 'old-transport')).status).toBe('permanently_skipped');
    expect(handleCompactionRetry({ cortex, dry_run: true }).matched).toBe(4);
  });
});

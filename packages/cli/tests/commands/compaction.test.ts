/**
 * Tests for `think compaction retry` / `backfill` (think-cli#120, #121).
 *
 * The daemon is mocked at the client: these tests cover what the CLI sends,
 * what it prints, when it stops, and that a dry run never asks the daemon to
 * compact. The handlers behind the RPCs are tested in
 * tests/daemon/compaction/.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { mockCall, mockClose, mockConnect } = vi.hoisted(() => ({
  mockCall: vi.fn(),
  mockClose: vi.fn(),
  mockConnect: vi.fn(),
}));

vi.mock('../../src/lib/daemon-client.js', () => {
  class DaemonUnavailableError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'DaemonUnavailableError';
    }
  }
  return { DaemonUnavailableError, connectDaemon: mockConnect };
});

vi.mock('../../src/lib/config.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/lib/config.js')>();
  return { ...mod, getConfig: () => ({ cortex: { active: 'team' } }) };
});

type Handler = (params: Record<string, unknown>) => unknown;

/** Route daemon calls by method name and record them. */
function daemon(handlers: Record<string, Handler>): Array<{ method: string; params: Record<string, unknown> }> {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  mockCall.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`unknown method: ${method}`);
    return handler(params);
  });
  mockConnect.mockResolvedValue({ call: mockCall, close: mockClose });
  return calls;
}

async function run(args: string[]): Promise<string> {
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const { compactionCommand } = await import('../../src/commands/compaction.js');
  await compactionCommand.parseAsync(args, { from: 'user' });
  logSpy.mockRestore();
  errSpy.mockRestore();
  return lines.join('\n');
}

beforeEach(() => {
  mockCall.mockReset();
  mockClose.mockReset();
  mockConnect.mockReset();
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = undefined;
});

// ---------------------------------------------------------------------------
// retry
// ---------------------------------------------------------------------------

describe('think compaction retry', () => {
  const RESULT = {
    matched: 12,
    by_reason: { 'retries-exhausted': 9, 'content-fault': 2, unrecorded: 1 },
    requeued: 0,
    over_limit: 0,
    dry_run: true,
  };

  it('--dry-run sends dry_run and prints the counts by reason', async () => {
    const calls = daemon({ compaction_retry: () => RESULT });
    const out = await run(['retry', '--dry-run']);

    expect(calls).toEqual([{ method: 'compaction_retry', params: { cortex: 'team', dry_run: true } }]);
    expect(out).toContain('12 permanently skipped entries match');
    expect(out).toContain('retries-exhausted 9, content-fault 2, unrecorded 1');
    expect(out).toContain('nothing was re-queued');
    expect(process.exitCode).toBeUndefined();
  });

  it('passes the filters through', async () => {
    const calls = daemon({ compaction_retry: () => ({ ...RESULT, dry_run: false, requeued: 5, over_limit: 7 }) });
    const out = await run([
      'retry', '--since', '2026-11-01', '--author', 'alice', '--reason', 'retries-exhausted', '--limit', '5',
    ]);

    expect(calls[0].params).toEqual({
      cortex: 'team',
      dry_run: false,
      since: '2026-11-01',
      author: 'alice',
      reason: 'retries-exhausted',
      limit: 5,
    });
    expect(out).toContain('re-queued 5 of 12');
    expect(out).toContain('7 more match');
  });

  it('rejects a bad flag before calling the daemon', async () => {
    const calls = daemon({ compaction_retry: () => RESULT });

    expect(await run(['retry', '--reason', 'network'])).toContain('--reason must be one of');
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    expect(await run(['retry', '--since', 'last-week'])).toContain('--since must be a date');
    expect(await run(['retry', '--limit', '0'])).toContain('--limit must be an integer');
    expect(calls).toEqual([]);
  });

  it('says so when nothing matches', async () => {
    daemon({ compaction_retry: () => ({ ...RESULT, matched: 0, by_reason: { 'retries-exhausted': 0, 'content-fault': 0, unrecorded: 0 } }) });
    expect(await run(['retry'])).toContain('no permanently skipped entries match');
  });

  it('explains a missing daemon and a daemon that predates the command', async () => {
    const { DaemonUnavailableError } = await import('../../src/lib/daemon-client.js');
    mockConnect.mockRejectedValue(new (DaemonUnavailableError as unknown as new (m: string) => Error)('down'));
    expect(await run(['retry'])).toContain('think daemon start');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    daemon({});
    const out = await run(['retry']);
    expect(out).toContain('unknown method: compaction_retry');
    expect(out).toContain('restart it with');
    expect(process.exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// backfill
// ---------------------------------------------------------------------------

function plan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    total_matching: 14_400,
    entries: [
      { id: 'e1', ts: '2026-03-01T00:00:00.000Z', author: 'me' },
      { id: 'e2', ts: '2026-03-02T00:00:00.000Z', author: 'alice' },
      { id: 'e3', ts: '2026-03-03T00:00:00.000Z', author: 'alice' },
    ],
    by_author: { me: 1, alice: 2 },
    other_authors: 2,
    not_indexed: 0,
    limit: 3,
    compaction_enabled: true,
    ...overrides,
  };
}

describe('think compaction backfill', () => {
  it('--dry-run asks for an estimate, prints it, and never asks the daemon to compact', async () => {
    const calls = daemon({
      compaction_backfill_plan: () => plan({
        estimate: {
          would_compact: 2,
          triage_skipped: 1,
          no_candidates: 0,
          input_tokens: 4321,
          max_output_tokens: 1200,
          provider: 'qwen (openai, qwen3)',
        },
      }),
    });
    const out = await run(['backfill', '--dry-run', '--limit', '3', '--since', '2026-03-01', '--until', '2026-03-31', '--author', 'alice']);

    expect(calls).toEqual([{
      method: 'compaction_backfill_plan',
      params: { cortex: 'team', estimate: true, limit: 3, since: '2026-03-01', until: '2026-03-31', author: 'alice' },
    }]);
    expect(out).toContain('14400 uncompacted entries match; a run would take the oldest 3 (limit 3)');
    expect(out).toContain('by author: alice 2, me 1');
    expect(out).toContain('2 of the 3 were written by other authors');
    expect(out).toContain('would be compacted (pass the triage gate): 2');
    expect(out).toContain('need no compaction (no LLM call):          1');
    expect(out).toContain('about 4,321 input, at most 1,200 output, on qwen (openai, qwen3)');
    expect(out).toContain('no price data is built in');
    expect(out).toContain('dry run: nothing was compacted');
    expect(process.exitCode).toBeUndefined();
  });

  it('a real run compacts each planned entry in order and prints the summary', async () => {
    const results: Record<string, unknown> = {
      e1: { result: 'compacted', compactedId: 'c1', supersedesApplied: 2, supersedesProposed: 0 },
      e2: { result: 'triage-skipped' },
      e3: { result: 'compacted', compactedId: 'c3', supersedesApplied: 1, supersedesProposed: 0 },
    };
    const calls = daemon({
      compaction_backfill_plan: () => plan(),
      compaction_run_one: (params) => results[params.id as string],
    });
    const out = await run(['backfill', '--limit', '3']);

    expect(calls[0]).toEqual({ method: 'compaction_backfill_plan', params: { cortex: 'team', estimate: false, limit: 3 } });
    expect(calls.slice(1).map((c) => c.params)).toEqual([
      // Other authors' entries are announced to the daemon log once.
      { cortex: 'team', id: 'e1', apply_supersedes: true, announce_others: 2 },
      { cortex: 'team', id: 'e2', apply_supersedes: true },
      { cortex: 'team', id: 'e3', apply_supersedes: true },
    ]);
    expect(out).toContain('This run compacts them with this machine\'s model');
    expect(out).toContain('backfill finished: 3 of 3 entries processed');
    expect(out).toMatch(/compacted:\s+2/);
    expect(out).toMatch(/triage-skipped \(no call\):\s+1/);
    expect(out).toMatch(/supersessions proposed:\s+3/);
    expect(out).toMatch(/supersessions applied:\s+3/);
    expect(out).toMatch(/failures:\s+0/);
    expect(out).toContain('14397 more match');
    expect(process.exitCode).toBeUndefined();
  });

  it('--no-apply-supersedes sends apply_supersedes: false and points at the review commands', async () => {
    const calls = daemon({
      compaction_backfill_plan: () => plan({ other_authors: 0 }),
      compaction_run_one: () => ({ result: 'compacted', compactedId: 'c', supersedesApplied: 0, supersedesProposed: 1 }),
    });
    const out = await run(['backfill', '--no-apply-supersedes']);

    expect(calls.slice(1).every((c) => c.params.apply_supersedes === false)).toBe(true);
    expect(calls[1].params).not.toHaveProperty('announce_others');
    expect(out).toContain('supersessions will be recorded as proposals, not applied');
    expect(out).toMatch(/supersessions proposed:\s+3/);
    expect(out).toMatch(/supersessions applied:\s+0/);
    expect(out).toContain('think supersession list --proposed');
  });

  it('says when compaction.supersedes is off, and prints no supersession counts', async () => {
    daemon({
      compaction_backfill_plan: () => plan({ other_authors: 0, supersedes: 'off' }),
      compaction_run_one: () => ({ result: 'compacted', compactedId: 'c', supersedesApplied: 0, supersedesProposed: 0 }),
    });
    const out = await run(['backfill']);

    expect(out).toContain('compaction.supersedes is "off": no entry will be hidden and no proposal recorded');
    expect(out).toContain('supersessions:            off (compaction.supersedes); nothing hidden');
    expect(out).not.toContain('supersessions applied');
    expect(out).not.toContain('think supersession list --proposed');
  });

  it('says when compaction.supersedes is hold, and points at the review commands', async () => {
    daemon({
      compaction_backfill_plan: () => plan({ other_authors: 0, supersedes: 'hold' }),
      compaction_run_one: () => ({ result: 'compacted', compactedId: 'c', supersedesApplied: 0, supersedesProposed: 1 }),
    });
    const out = await run(['backfill']);

    expect(out).toContain('compaction.supersedes is "hold": supersessions will be recorded as proposals, not applied');
    expect(out).toMatch(/supersessions applied:\s+0/);
    expect(out).toContain('think supersession list --proposed');
  });

  it('stops at once when the provider is unreachable, and exits 1', async () => {
    const calls = daemon({
      compaction_backfill_plan: () => plan(),
      compaction_run_one: (params) => params.id === 'e1'
        ? { result: 'compacted', compactedId: 'c1', supersedesApplied: 0, supersedesProposed: 0 }
        : { result: 'failed', failure: 'outage', message: "can't reach your LLM server" },
    });
    const out = await run(['backfill']);

    // e3 was never attempted.
    expect(calls.filter((c) => c.method === 'compaction_run_one').map((c) => c.params.id)).toEqual(['e1', 'e2']);
    expect(out).toContain('backfill stopped: 2 of 3 entries processed');
    expect(out).toContain('the compaction provider is unreachable');
    expect(out).toContain('run the same command again');
    expect(out).toMatch(/failures:\s+1/);
    expect(process.exitCode).toBe(1);
  });

  it('counts a content fault as a failure but keeps going', async () => {
    daemon({
      compaction_backfill_plan: () => plan(),
      compaction_run_one: (params) => params.id === 'e2'
        ? { result: 'failed', failure: 'content', message: 'response_invalid' }
        : { result: 'compacted', compactedId: 'c', supersedesApplied: 0, supersedesProposed: 0 },
    });
    const out = await run(['backfill']);

    expect(out).toContain('backfill finished: 3 of 3 entries processed');
    expect(out).toMatch(/compacted:\s+2/);
    expect(out).toMatch(/failures:\s+1/);
    expect(out).toContain('1 unusable responses, now permanently skipped');
    expect(process.exitCode).toBeUndefined();
  });

  it('stops after five entries in a row fail', async () => {
    const entries = Array.from({ length: 8 }, (_, i) => ({ id: `e${i}`, ts: '2026-03-01T00:00:00.000Z', author: 'me' }));
    const calls = daemon({
      compaction_backfill_plan: () => plan({ entries, by_author: { me: 8 }, other_authors: 0, limit: 8 }),
      compaction_run_one: () => ({ result: 'failed', failure: 'transient', message: 'HTTP 400' }),
    });
    const out = await run(['backfill']);

    expect(calls.filter((c) => c.method === 'compaction_run_one')).toHaveLength(5);
    expect(out).toContain('5 entries in a row failed');
    expect(process.exitCode).toBe(1);
  });

  it('refuses a real run while compaction is disabled, without compacting', async () => {
    const calls = daemon({
      compaction_backfill_plan: () => plan({ compaction_enabled: false }),
      compaction_run_one: () => ({ result: 'disabled' }),
    });
    const out = await run(['backfill']);

    expect(out).toContain('compaction is disabled on this machine');
    expect(calls.map((c) => c.method)).toEqual(['compaction_backfill_plan']);
    expect(process.exitCode).toBe(1);
  });

  it('says so when nothing matches, and rejects bad flags before calling the daemon', async () => {
    const calls = daemon({ compaction_backfill_plan: () => plan({ total_matching: 0, entries: [], by_author: {}, other_authors: 0 }) });
    expect(await run(['backfill'])).toContain('no uncompacted entries match');

    calls.length = 0;
    expect(await run(['backfill', '--until', 'someday'])).toContain('--until must be a date');
    expect(await run(['backfill', '--limit', '50001'])).toContain('--limit must be an integer');
    expect(calls).toEqual([]);
  });
});

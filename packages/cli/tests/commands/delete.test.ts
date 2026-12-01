/**
 * Tests for bulk `think delete` at the CLI (think-cli#128).
 *
 * The daemon is mocked at the client: these cover what the CLI sends, what it
 * prints, and above all when it refuses to go further. A bulk delete hides
 * entries on every peer, so every path that reaches the real `delete_bulk`
 * call is spelled out here. The handlers are tested in
 * tests/daemon/delete-bulk-handler.test.ts.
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

type Call = { method: string; params: Record<string, unknown> };
type Handler = (params: Record<string, unknown>) => unknown;

function daemon(handlers: Record<string, Handler>): Call[] {
  const calls: Call[] = [];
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
  // A fresh module per run: commander keeps option values on the command object.
  vi.resetModules();
  const { deleteCommand } = await import('../../src/commands/delete.js');
  await deleteCommand.parseAsync(args, { from: 'user' });
  logSpy.mockRestore();
  errSpy.mockRestore();
  return lines.join('\n');
}

const PLAN = {
  cortex: 'team',
  total_matching: 3,
  selected: 3,
  limit: 10_000,
  live_total: 40,
  by_author: [{ author: 'proxy', count: 3 }],
  by_month: [{ month: '2026-06', count: 2 }, { month: '2026-07', count: 1 }],
  from: '2026-06-01T00:00:00.000Z',
  to: '2026-07-04T00:00:00.000Z',
  sample: [{ id: 'e-1', ts: '2026-06-01T00:00:00.000Z', author: 'proxy', content: 'PR 12 merged by someone' }],
  selector: 'author=proxy source=github:',
  dry_run: true,
  deleted: 0,
  batch_id: null,
  lines: 0,
};

/** A daemon that previews with PLAN and, on the real call, reports the batch. */
function bulkDaemon(plan = PLAN): Call[] {
  return daemon({
    delete_bulk: (params) =>
      params['dry_run'] === true
        ? plan
        : { ...plan, dry_run: false, deleted: plan.selected, batch_id: 'del-20261130-0a1b2c3d', lines: 1 },
  });
}

const realCalls = (calls: Call[]) => calls.filter((c) => c.method === 'delete_bulk' && c.params['dry_run'] !== true);

let stdinTty: PropertyDescriptor | undefined;
let stdoutTty: PropertyDescriptor | undefined;

function setTty(value: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true });
}

beforeEach(() => {
  mockCall.mockReset();
  mockClose.mockReset();
  mockConnect.mockReset();
  process.exitCode = undefined;
  stdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  // No terminal unless a test says so: the way an agent or a script runs it.
  setTty(false);
});

afterEach(() => {
  process.exitCode = undefined;
  if (stdinTty) Object.defineProperty(process.stdin, 'isTTY', stdinTty);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  if (stdoutTty) Object.defineProperty(process.stdout, 'isTTY', stdoutTty);
  else delete (process.stdout as { isTTY?: boolean }).isTTY;
});

describe('think delete: bulk dry run', () => {
  it('previews counts by author and month and a sample, and never makes the real call', async () => {
    const calls = bulkDaemon();
    const out = await run(['--author', 'proxy', '--source', 'github:', '--dry-run']);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.params).toEqual({ cortex: 'team', author: 'proxy', source: 'github:', dry_run: true });
    expect(realCalls(calls)).toHaveLength(0);
    expect(out).toContain('[team] 3 live memories match author=proxy source=github:');
    expect(out).toContain('of 40 live memories in this cortex');
    expect(out).toContain('2026-06-01 to 2026-07-04');
    expect(out).toContain('by author: proxy 3');
    expect(out).toContain('by month:  2026-06 2, 2026-07 1');
    expect(out).toContain('e-1  PR 12 merged by someone');
    expect(out).toContain('dry run: nothing was deleted');
    expect(process.exitCode).toBeUndefined();
  });

  it('passes every selector through, and says when a limit cuts the run short', async () => {
    const calls = bulkDaemon({ ...PLAN, total_matching: 9, selected: 3, limit: 3 });
    const out = await run([
      '--author', 'proxy', '--since', '2026-06-01', '--until', '2026-07-31', '--source', 'github:',
      '--match', 'merged', '--limit', '3', '--dry-run',
    ]);
    expect(calls[0]!.params).toEqual({
      cortex: 'team', author: 'proxy', since: '2026-06-01', until: '2026-07-31', source: 'github:',
      match: 'merged', limit: '3', dry_run: true,
    });
    expect(out).toContain('9 live memories match');
    expect(out).toContain('this run takes the oldest 3 (limit 3)');
  });

  it('strips control characters from text that came out of the cortex', async () => {
    bulkDaemon({
      ...PLAN,
      by_author: [{ author: 'pro\u001b[2Jxy', count: 3 }],
      sample: [{ id: 'e-1', ts: '2026-06-01T00:00:00.000Z', author: 'proxy', content: 'line one\n\u001b]0;owned\u0007line two' }],
    });
    const out = await run(['--author', 'proxy', '--dry-run']);
    // eslint-disable-next-line no-control-regex
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  });

  it('a selection that matches nothing says so and exits 0', async () => {
    const calls = bulkDaemon({ ...PLAN, total_matching: 0, selected: 0, by_author: [], by_month: [], sample: [], from: null, to: null });
    const out = await run(['--author', 'nobody', '--yes']);
    expect(out).toContain('0 live memories match');
    expect(out).toContain('nothing to delete');
    expect(realCalls(calls)).toHaveLength(0);
    expect(process.exitCode).toBeUndefined();
  });
});

describe('think delete: bulk confirmation', () => {
  it('refuses with no terminal and no --yes, after showing the preview', async () => {
    const calls = bulkDaemon();
    const out = await run(['--author', 'proxy']);
    expect(out).toContain('3 live memories match');
    expect(out).toContain('not confirmed');
    expect(out).toContain('--yes');
    expect(out).toContain('--dry-run');
    expect(realCalls(calls)).toHaveLength(0);
    expect(process.exitCode).toBe(1);
  });

  it('--yes proceeds, tied to the previewed count, and prints the batch id and how to undo', async () => {
    const calls = bulkDaemon();
    const out = await run(['--author', 'proxy', '--source', 'github:', '--yes']);

    expect(calls.map((c) => c.params['dry_run'] === true)).toEqual([true, false]);
    expect(realCalls(calls)[0]!.params).toEqual({ cortex: 'team', author: 'proxy', source: 'github:', expect: 3 });
    expect(out).toContain('hid 3 entries as batch del-20261130-0a1b2c3d (1 line queued for sync)');
    expect(out).toContain('undo: think delete --restore del-20261130-0a1b2c3d');
    expect(out).toContain('peers on think 3.9.0 or earlier do not apply a batch');
    expect(process.exitCode).toBeUndefined();
  });

  it('says so when the selection is every live memory in the cortex', async () => {
    bulkDaemon({ ...PLAN, total_matching: 40, selected: 40, live_total: 40 });
    const out = await run(['--until', '2100-01-01', '--dry-run']);
    expect(out).toContain('that is every live memory in this cortex (40)');
  });

  it('reports what is left when the run was capped', async () => {
    bulkDaemon({ ...PLAN, total_matching: 12, selected: 3, limit: 3 });
    const out = await run(['--author', 'proxy', '--limit', '3', '--yes']);
    expect(out).toContain('9 more match; run the same command again');
  });

  it('a refusal from the daemon (selection changed) is an error, not a success', async () => {
    const calls = daemon({
      delete_bulk: (params) => {
        if (params['dry_run'] === true) return PLAN;
        throw new Error('delete: the selection changed since it was previewed (3 entries then, 4 now); run it again');
      },
    });
    const out = await run(['--author', 'proxy', '--yes']);
    expect(realCalls(calls)).toHaveLength(1);
    expect(out).toContain('selection changed since it was previewed');
    expect(out).not.toContain('hid ');
    expect(process.exitCode).toBe(1);
  });
});

describe('think delete: what is rejected before the daemon is asked', () => {
  it('a blank selector value', async () => {
    for (const args of [['--author', ''], ['--source', '  '], ['--author', 'proxy', '--match', '']]) {
      const calls = bulkDaemon();
      const out = await run([...args, '--yes']);
      expect(out).toContain('needs a value');
      expect(calls).toHaveLength(0);
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    }
  });

  it('a bad date, a reversed range, a limit out of bounds', async () => {
    for (const [args, message] of [
      [['--since', 'last week'], '--since must be a date'],
      [['--since', '2026-07-01', '--until', '2026-06-01'], '--since must be earlier than --until'],
      [['--author', 'proxy', '--limit', '0'], '--limit must be an integer from 1 to 10000'],
      [['--author', 'proxy', '--limit', '10001'], '--limit must be an integer from 1 to 10000'],
    ] as const) {
      const calls = bulkDaemon();
      const out = await run([...args, '--yes']);
      expect(out).toContain(message);
      expect(calls).toHaveLength(0);
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    }
  });

  it('--dry-run, --yes, --limit or --force with --restore or --batches: nothing is done', async () => {
    for (const args of [
      ['--restore', 'del-20261130-0a1b2c3d', '--dry-run'],
      ['--restore', 'del-20261130-0a1b2c3d', '--yes'],
      ['--restore', 'del-20261130-0a1b2c3d', '--limit', '5'],
      ['--restore', 'del-20261130-0a1b2c3d', '--force'],
      ['--batches', '--dry-run'],
    ]) {
      const calls = bulkDaemon();
      const out = await run(args);
      expect(out).toContain('nothing was done');
      // The daemon is never asked: a "preview" of a restore must not restore.
      expect(calls).toHaveLength(0);
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    }
  });

  it('--force with a bulk selector is refused, not ignored', async () => {
    const calls = bulkDaemon();
    const out = await run(['--author', 'proxy', '--force']);
    expect(out).toContain('--force does not apply to a bulk delete');
    expect(calls).toHaveLength(0);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it('mixing a bulk selector with --id or --last, or two modes at once', async () => {
    for (const args of [
      ['--author', 'proxy', '--id', 'e-1'],
      ['--author', 'proxy', '--last'],
      ['--author', 'proxy', '--batches'],
      ['--restore', 'del-20261130-0a1b2c3d', '--batches'],
      ['--restore', 'del-20261130-0a1b2c3d', '--match', 'x'],
    ]) {
      const calls = bulkDaemon();
      const out = await run(args);
      expect(out).toContain('Use one of:');
      expect(calls).toHaveLength(0);
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    }
  });

  it('--dry-run, --yes or --limit without a bulk selector', async () => {
    for (const args of [['--match', 'x', '--dry-run'], ['--id', 'e-1', '--yes'], ['--last', '--limit', '5']]) {
      const calls = bulkDaemon();
      const out = await run(args);
      expect(out).toContain('apply to a bulk delete');
      expect(calls).toHaveLength(0);
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    }
  });
});

describe('think delete: the single-entry forms are unchanged', () => {
  it('--id still calls the delete RPC with the id alone', async () => {
    const calls = daemon({ delete: () => ({ deleted: 1, entries: [{ id: 'e-1', content: 'gone' }] }) });
    const out = await run(['--id', 'e-1']);
    expect(calls).toEqual([{ method: 'delete', params: { cortex: 'team', id: 'e-1' } }]);
    expect(out).toContain('deleted 1 entry (tombstone queued for sync)');
  });

  it('--match alone still goes to the delete RPC, with --force passed through', async () => {
    const calls = daemon({ delete: () => ({ deleted: 0, entries: [] }) });
    await run(['--match', 'wrong fact', '--force']);
    expect(calls).toEqual([{ method: 'delete', params: { cortex: 'team', match: 'wrong fact', force: true } }]);
    expect(process.exitCode).toBe(1);
  });
});

describe('think delete --restore / --batches', () => {
  it('restores by batch id and reports what could not come back', async () => {
    const calls = daemon({
      delete_restore: () => ({
        cortex: 'team', batch_id: 'del-20261130-0a1b2c3d', known: true, alreadyRestored: false,
        restored: 7, forgotten: 2, unchanged: 1, members: 10,
      }),
    });
    const out = await run(['--restore', 'del-20261130-0a1b2c3d']);
    expect(calls).toEqual([{ method: 'delete_restore', params: { cortex: 'team', batch_id: 'del-20261130-0a1b2c3d' } }]);
    expect(out).toContain('restored 7 of 10 entries from batch del-20261130-0a1b2c3d');
    expect(out).toContain('2 not restored: erased by `think forget`');
    expect(out).toContain('1 left as they are');
    expect(process.exitCode).toBeUndefined();
  });

  it('rejects something that is not a batch id without asking the daemon', async () => {
    const calls = daemon({});
    const out = await run(['--restore', 'e-1']);
    expect(out).toContain('--restore takes a batch id like');
    expect(calls).toHaveLength(0);
    expect(process.exitCode).toBe(1);
  });

  it('an unknown batch is an error; an already-restored one is not', async () => {
    daemon({ delete_restore: () => ({ cortex: 'team', batch_id: 'del-20261130-0a1b2c3d', known: false, alreadyRestored: false, restored: 0, forgotten: 0, unchanged: 0, members: 0 }) });
    expect(await run(['--restore', 'del-20261130-0a1b2c3d'])).toContain('no delete batch del-20261130-0a1b2c3d is known on this machine');
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;

    daemon({ delete_restore: () => ({ cortex: 'team', batch_id: 'del-20261130-0a1b2c3d', known: true, alreadyRestored: true, restored: 0, forgotten: 0, unchanged: 0, members: 3 }) });
    expect(await run(['--restore', 'del-20261130-0a1b2c3d'])).toContain('was already restored; nothing changed');
    expect(process.exitCode).toBeUndefined();
  });

  it('--batches lists what this machine knows', async () => {
    daemon({
      delete_batches: () => ({
        cortex: 'team',
        batches: [
          { batch_id: 'del-20261130-0a1b2c3d', deleted_at: '2026-11-30T10:00:00.000Z', author: 'matt', selector: 'author=proxy source=github:', restored_at: null, members: 4812 },
          { batch_id: 'del-20261101-bbbbbbbb', deleted_at: '2026-11-01T09:00:00.000Z', author: 'ana', selector: 'author=proxy', restored_at: '2026-11-02T09:00:00.000Z', members: 12 },
        ],
      }),
    });
    const out = await run(['--batches']);
    expect(out).toContain('del-20261130-0a1b2c3d  2026-11-30 10:00    4812 entries  in force');
    expect(out).toContain('by matt: author=proxy source=github:');
    expect(out).toContain('restored 2026-11-02');
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Database } from '../../src/serve/db.js';
import { addSubscription } from '../../src/serve/admin.js';
import {
  CLEARED_PAYLOAD_JSON,
  DEFAULT_EVENTS_RETENTION_DAYS,
  EventsRetentionError,
  parseEventsRetentionDays,
  parsePurgeBefore,
  pruneEvents,
  purgeEventsBefore,
} from '../../src/serve/event-retention.js';
import { BootGuardError, runBootGuards } from '../../src/serve/boot.js';
import { createScheduler } from '../../src/serve/scheduler/index.js';
import { buildDefaultRegistry } from '../../src/serve/connectors/registry.js';
import { createVault } from '../../src/serve/vault/index.js';
import { serveCommand } from '../../src/commands/serve.js';
import { randomBytes } from 'node:crypto';

const NOW = new Date('2026-12-09T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

function seed(
  db: Database,
  subId: string,
  rows: { id: string; createdAt: string; curatedAt: string | null }[],
): void {
  const ins = db.prepare(
    'INSERT INTO events (id, subscription_id, payload_json, episode_key, created_at, curated_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const r of rows) {
    ins.run(r.id, subId, JSON.stringify({ transcript: `secret ${r.id}` }), r.id, r.createdAt, r.curatedAt);
  }
}

function rows(db: Database): { id: string; payload_json: string; curated_at: string | null }[] {
  return db
    .prepare('SELECT id, payload_json, curated_at FROM events ORDER BY id')
    .all() as unknown as { id: string; payload_json: string; curated_at: string | null }[];
}

describe('parseEventsRetentionDays', () => {
  it('defaults to 30 when unset or empty', () => {
    expect(DEFAULT_EVENTS_RETENTION_DAYS).toBe(30);
    expect(parseEventsRetentionDays(undefined)).toBe(30);
    expect(parseEventsRetentionDays('')).toBe(30);
  });

  it('accepts 0 and positive integers', () => {
    expect(parseEventsRetentionDays('0')).toBe(0);
    expect(parseEventsRetentionDays('7')).toBe(7);
  });

  it('rejects negatives, fractions and words', () => {
    for (const bad of ['-1', '1.5', 'forever']) {
      expect(() => parseEventsRetentionDays(bad)).toThrow(EventsRetentionError);
    }
  });

  it('is read by the boot guards from THINK_EVENTS_RETENTION_DAYS', () => {
    expect(runBootGuards({ THINK_TOKEN: 't' } as NodeJS.ProcessEnv).eventsRetentionDays).toBe(30);
    expect(
      runBootGuards({ THINK_TOKEN: 't', THINK_EVENTS_RETENTION_DAYS: '0' } as NodeJS.ProcessEnv)
        .eventsRetentionDays,
    ).toBe(0);
    expect(() =>
      runBootGuards({ THINK_TOKEN: 't', THINK_EVENTS_RETENTION_DAYS: 'x' } as NodeJS.ProcessEnv),
    ).toThrow(BootGuardError);
  });
});

describe('pruneEvents', () => {
  let db: Database;
  let subId: string;

  beforeEach(() => {
    db = openDb(':memory:');
    subId = addSubscription(db, 'mock', '3').subscription.id;
    seed(db, subId, [
      { id: 'a-curated-old', createdAt: daysAgo(60), curatedAt: daysAgo(59) },
      { id: 'b-curated-new', createdAt: daysAgo(1), curatedAt: daysAgo(1) },
      { id: 'c-uncurated-old', createdAt: daysAgo(31), curatedAt: null },
      { id: 'd-uncurated-new', createdAt: daysAgo(29), curatedAt: null },
    ]);
  });

  it('clears curated payloads, keeps their rows, and deletes old uncurated rows', () => {
    const r = pruneEvents(db, { retentionDays: 30, now: NOW });
    expect(r).toEqual({ payloads_cleared: 2, uncurated_deleted: 1 });
    const after = rows(db);
    expect(after.map((x) => x.id)).toEqual(['a-curated-old', 'b-curated-new', 'd-uncurated-new']);
    expect(after[0].payload_json).toBe(CLEARED_PAYLOAD_JSON);
    expect(after[1].payload_json).toBe(CLEARED_PAYLOAD_JSON);
    expect(after[0].curated_at).not.toBeNull();
    expect(after[2].payload_json).toContain('secret d-uncurated-new');
  });

  it('is idempotent', () => {
    pruneEvents(db, { retentionDays: 30, now: NOW });
    expect(pruneEvents(db, { retentionDays: 30, now: NOW })).toEqual({
      payloads_cleared: 0,
      uncurated_deleted: 0,
    });
  });

  it('retentionDays 0 keeps uncurated rows forever but still clears curated payloads', () => {
    const r = pruneEvents(db, { retentionDays: 0, now: NOW });
    expect(r).toEqual({ payloads_cleared: 2, uncurated_deleted: 0 });
    expect(rows(db)).toHaveLength(4);
  });

  it('a curated row whose payload was cleared still dedups a re-emitted id', () => {
    pruneEvents(db, { retentionDays: 30, now: NOW });
    const r = db
      .prepare(
        'INSERT OR IGNORE INTO events (id, subscription_id, payload_json, episode_key, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run('a-curated-old', subId, '{}', 'a', NOW.toISOString());
    expect(Number(r.changes)).toBe(0);
  });
});

describe('scheduler runs the prune pass every tick', () => {
  it('reports the prune result and applies the configured window', async () => {
    // The prune pass uses wall-clock time, so seed relative to it.
    const ago = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    const db = openDb(':memory:');
    // No mock subscription: a subscription with no registered connector is
    // skipped, so the tick inserts nothing and only the seeded rows exist.
    const subId = addSubscription(db, 'nonexistent-kind', 'x').subscription.id;
    seed(db, subId, [
      { id: 'curated', createdAt: ago(2), curatedAt: ago(2) },
      { id: 'stale', createdAt: ago(8), curatedAt: null },
      { id: 'fresh', createdAt: ago(6), curatedAt: null },
    ]);
    const scheduler = createScheduler({
      db,
      registry: buildDefaultRegistry(),
      vault: createVault(randomBytes(32)),
      intervalMs: 60_000,
      eventsRetentionDays: 7,
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const report = await scheduler.tickOnce();
      expect(report.prune).toEqual({ payloads_cleared: 1, uncurated_deleted: 1 });
      expect(rows(db).map((x) => x.id)).toEqual(['curated', 'fresh']);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('purgeEventsBefore / parsePurgeBefore', () => {
  it('deletes curated and uncurated rows ingested before the date', () => {
    const db = openDb(':memory:');
    const subId = addSubscription(db, 'mock', '3').subscription.id;
    seed(db, subId, [
      { id: 'old-curated', createdAt: '2026-10-01T00:00:00.000Z', curatedAt: '2026-10-01T00:01:00.000Z' },
      { id: 'old-uncurated', createdAt: '2026-10-31T23:59:59.000Z', curatedAt: null },
      { id: 'new', createdAt: '2026-11-01T00:00:00.000Z', curatedAt: null },
    ]);
    expect(purgeEventsBefore(db, parsePurgeBefore('2026-11-01'))).toBe(2);
    expect(rows(db).map((x) => x.id)).toEqual(['new']);
  });

  it('reads a bare date as UTC midnight and accepts ISO timestamps', () => {
    expect(parsePurgeBefore('2026-11-01').toISOString()).toBe('2026-11-01T00:00:00.000Z');
    expect(parsePurgeBefore('2026-11-01T06:30:00Z').toISOString()).toBe('2026-11-01T06:30:00.000Z');
  });

  it('rejects an unreadable date', () => {
    expect(() => parsePurgeBefore('last tuesday')).toThrow(EventsRetentionError);
    expect(() => parsePurgeBefore('')).toThrow(EventsRetentionError);
  });
});

describe('think serve purge', () => {
  let tmpDir: string;
  let prevDbPath: string | undefined;
  let prevExitCode: number | string | undefined;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'serve-purge-'));
    prevDbPath = process.env.THINK_DB_PATH;
    process.env.THINK_DB_PATH = join(tmpDir, 'proxy.sqlite');
    prevExitCode = process.exitCode;
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    process.exitCode = prevExitCode;
    if (prevDbPath === undefined) delete process.env.THINK_DB_PATH;
    else process.env.THINK_DB_PATH = prevDbPath;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function purgeCmd() {
    const sub = serveCommand.commands.find((c) => c.name() === 'purge');
    if (!sub) throw new Error('expected `serve purge` to be registered');
    return sub;
  }

  it('deletes rows before the date from the proxy DB', async () => {
    const db = openDb(process.env.THINK_DB_PATH!);
    const subId = addSubscription(db, 'mock', '3').subscription.id;
    seed(db, subId, [
      { id: 'old', createdAt: '2026-10-01T00:00:00.000Z', curatedAt: null },
      { id: 'new', createdAt: '2026-12-01T00:00:00.000Z', curatedAt: null },
    ]);
    db.close();

    await purgeCmd().parseAsync(['node', 'purge', '--before', '2026-11-01']);

    const after = openDb(process.env.THINK_DB_PATH!);
    try {
      expect(rows(after).map((x) => x.id)).toEqual(['new']);
    } finally {
      after.close();
    }
    expect(logSpy.mock.calls.flat().join('\n')).toContain('purged 1 event row(s)');
    expect(process.exitCode).toBeUndefined();
  });

  it('exits 1 on an unreadable date without creating the DB', async () => {
    await purgeCmd().parseAsync(['node', 'purge', '--before', 'yesterday-ish']);
    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('--before must be a date');
    expect(existsSync(process.env.THINK_DB_PATH!)).toBe(false);
  });
});

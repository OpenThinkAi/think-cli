/**
 * think-cli#120/#121 — the shared "what still needs compaction" scan, the
 * backlog counts built on it, and the filter parsers.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@huggingface/transformers', () => ({
  pipeline: vi.fn().mockResolvedValue(vi.fn().mockResolvedValue({ data: new Float32Array(384) })),
}));

let thinkHome: string;

beforeEach(() => {
  thinkHome = mkdtempSync(join(tmpdir(), 'think-scan-test-'));
  process.env.THINK_HOME = thinkHome;
  const configDir = join(thinkHome, 'config');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({ peerId: 'peer-me', cortex: { author: 'me' } }) + '\n',
    { mode: 0o600 },
  );
});

afterEach(() => {
  delete process.env.THINK_HOME;
  rmSync(thinkHome, { recursive: true, force: true });
});

interface Line {
  id: string;
  ts: string;
  author?: string;
  origin_peer_id?: string;
  kind?: string;
  compacted_from?: string[] | null;
  deleted_at?: string | null;
}

/** Write L1 pages and mirror every line into L2, as a synced cortex would have them. */
async function seedCortex(
  cortex: string,
  pages: Line[][],
  l2: { skipIndex?: string[]; status?: Record<string, string>; links?: Array<[string, string]> } = {},
): Promise<void> {
  const { getCortexDb } = await import('../../src/db/engrams.js');
  const repoDir = join(thinkHome, 'repo', cortex);
  mkdirSync(repoDir, { recursive: true });
  const db = getCortexDb(cortex);
  pages.forEach((lines, index) => {
    const full = lines.map((line) => ({
      author: 'me',
      origin_peer_id: 'peer-me',
      kind: 'memory',
      compacted_from: null,
      deleted_at: null,
      content: `content of ${line.id}`,
      ...line,
    }));
    writeFileSync(
      join(repoDir, `${String(index + 1).padStart(6, '0')}.jsonl`),
      full.map((line) => JSON.stringify(line)).join('\n') + '\n',
      'utf-8',
    );
    for (const line of full) {
      if (l2.skipIndex?.includes(line.id)) continue;
      db.prepare(`
        INSERT INTO memories
          (id, ts, author, content, source_ids, created_at, deleted_at, sync_version, origin_peer_id, kind, compaction_status)
        VALUES (?, ?, ?, ?, '[]', ?, ?, 1, ?, ?, ?)
      `).run(line.id, line.ts, line.author, line.content, line.ts, line.deleted_at, line.origin_peer_id, line.kind, l2.status?.[line.id] ?? null);
    }
  });
  for (const [rawId, compactedId] of l2.links ?? []) {
    db.prepare('INSERT INTO compaction_links (raw_id, compacted_id) VALUES (?, ?)').run(rawId, compactedId);
  }
}

describe('scanUncompacted', () => {
  it('returns only raw memory entries that still need compaction', async () => {
    const { scanUncompacted } = await import('../../src/lib/compaction-scan.js');
    const cortex = 'scan-rules';
    await seedCortex(
      cortex,
      [[
        { id: 'pending', ts: '2026-11-01T00:00:00.000Z' },
        { id: 'linked-here', ts: '2026-11-02T00:00:00.000Z' },
        { id: 'compacted-elsewhere', ts: '2026-11-03T00:00:00.000Z', author: 'alice', origin_peer_id: 'peer-a' },
        { id: 'done', ts: '2026-11-04T00:00:00.000Z' },
        { id: 'skipped', ts: '2026-11-05T00:00:00.000Z' },
        { id: 'deleted', ts: '2026-11-06T00:00:00.000Z', deleted_at: '2026-11-07T00:00:00.000Z' },
        { id: 'an-event', ts: '2026-11-07T00:00:00.000Z', kind: 'event' },
        { id: 'deferred', ts: '2026-11-08T00:00:00.000Z' },
        // A compaction written by another peer: it is not raw, and the entry
        // it folded must not be compacted a second time here.
        { id: 'peer-compaction', ts: '2026-11-09T00:00:00.000Z', author: 'alice', compacted_from: ['compacted-elsewhere'] },
      ]],
      {
        status: { done: 'completed', skipped: 'permanently_skipped', deferred: 'deferred' },
        links: [['linked-here', 'some-compaction']],
      },
    );

    const scan = scanUncompacted(cortex);
    expect(scan.entries.map((e) => e.id)).toEqual(['pending', 'deferred']);
    expect(scan.totalMatching).toBe(2);
    expect(scan.entries[1].status).toBe('deferred');
    expect(scan.entries[0].indexed).toBe(true);
  });

  it('reads across pages, returns oldest first, and reports entries L2 has not indexed', async () => {
    const { scanUncompacted } = await import('../../src/lib/compaction-scan.js');
    const cortex = 'scan-pages';
    await seedCortex(
      cortex,
      [
        [{ id: 'a', ts: '2026-01-01T00:00:00.000Z' }, { id: 'b', ts: '2026-02-01T00:00:00.000Z' }],
        [{ id: 'c', ts: '2026-03-01T00:00:00.000Z' }, { id: 'd', ts: '2026-04-01T00:00:00.000Z' }],
      ],
      { skipIndex: ['d'] },
    );

    const scan = scanUncompacted(cortex);
    expect(scan.entries.map((e) => e.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(scan.entries.find((e) => e.id === 'd')?.indexed).toBe(false);
  });

  it('limit keeps the newest by default and the oldest on request, and still counts every match', async () => {
    const { scanUncompacted } = await import('../../src/lib/compaction-scan.js');
    const cortex = 'scan-limit';
    await seedCortex(cortex, [[
      { id: 'a', ts: '2026-01-01T00:00:00.000Z' },
      { id: 'b', ts: '2026-02-01T00:00:00.000Z' },
      { id: 'c', ts: '2026-03-01T00:00:00.000Z' },
      { id: 'd', ts: '2026-04-01T00:00:00.000Z' },
    ]]);

    const newest = scanUncompacted(cortex, { limit: 2 });
    expect(newest.entries.map((e) => e.id)).toEqual(['c', 'd']);
    expect(newest.totalMatching).toBe(4);

    const oldest = scanUncompacted(cortex, { limit: 2, keep: 'oldest' });
    expect(oldest.entries.map((e) => e.id)).toEqual(['a', 'b']);
    expect(oldest.totalMatching).toBe(4);
  });

  it('filters by date range, author and ownership', async () => {
    const { scanUncompacted } = await import('../../src/lib/compaction-scan.js');
    const cortex = 'scan-filters';
    await seedCortex(cortex, [[
      { id: 'mine-old', ts: '2026-01-01T00:00:00.000Z' },
      { id: 'alice-mid', ts: '2026-06-01T00:00:00.000Z', author: 'alice', origin_peer_id: 'peer-a' },
      { id: 'mine-other-machine', ts: '2026-07-01T00:00:00.000Z', author: 'me', origin_peer_id: 'peer-laptop' },
      { id: 'renamed-here', ts: '2026-08-01T00:00:00.000Z', author: 'old-name', origin_peer_id: 'peer-me' },
      { id: 'bob-new', ts: '2026-11-01T00:00:00.000Z', author: 'bob', origin_peer_id: 'peer-b' },
    ]]);

    const ids = (options: Parameters<typeof scanUncompacted>[1]) =>
      scanUncompacted(cortex, options).entries.map((e) => e.id);

    expect(ids({ since: '2026-06-01T00:00:00.000Z' })).toEqual(['alice-mid', 'mine-other-machine', 'renamed-here', 'bob-new']);
    // `until` is exclusive.
    expect(ids({ until: '2026-06-01T00:00:00.000Z' })).toEqual(['mine-old']);
    expect(ids({ author: 'alice' })).toEqual(['alice-mid']);
    // Own = this author on any machine, or anything written on this machine.
    expect(ids({ ownOnly: { author: 'me', peerId: 'peer-me' } })).toEqual(['mine-old', 'mine-other-machine', 'renamed-here']);
  });

  it('reads the cortex branch, not the working tree, which holds another cortex', async () => {
    const { scanUncompacted } = await import('../../src/lib/compaction-scan.js');
    const cortex = 'scan-branch';
    // Pages on disk, mirrored into L2.
    await seedCortex(cortex, [[
      { id: 'b1', ts: '2026-11-01T00:00:00.000Z' },
      { id: 'b2', ts: '2026-11-02T00:00:00.000Z' },
    ]]);

    // Put those pages on `origin/<cortex>` and leave the working tree on a
    // different cortex's branch with no directory for this one — the state a
    // machine with several cortexes is in, since the daemon writes pages with
    // git plumbing and never checks the branch out.
    const repo = join(thinkHome, 'repo');
    const git = (...args: string[]): string =>
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
        { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
    git('init', '--quiet', '--initial-branch', cortex);
    git('add', '.');
    git('commit', '--quiet', '-m', 'pages');
    git('update-ref', `refs/remotes/origin/${cortex}`, 'HEAD');
    git('checkout', '--quiet', '--orphan', 'other-cortex');
    git('rm', '-r', '--quiet', '--cached', '.');
    rmSync(join(repo, cortex), { recursive: true, force: true });
    expect(existsSync(join(repo, cortex))).toBe(false);

    const scan = scanUncompacted(cortex);
    expect(scan.entries.map((e) => e.id)).toEqual(['b1', 'b2']);
    expect(scan.totalMatching).toBe(2);
  });

  it('returns nothing for a cortex with no L1 directory or an invalid name', async () => {
    const { scanUncompacted } = await import('../../src/lib/compaction-scan.js');
    expect(scanUncompacted('never-created')).toEqual({ entries: [], totalMatching: 0 });
    expect(scanUncompacted('../escape')).toEqual({ entries: [], totalMatching: 0 });
  });
});

describe('readCompactionBacklog', () => {
  it('counts skipped by reason, stuck statuses, and uncompacted entries (all and own)', async () => {
    const { readCompactionBacklog } = await import('../../src/lib/compaction-backlog.js');
    const { getCortexDb, closeCortexDb } = await import('../../src/db/engrams.js');
    const cortex = 'backlog-counts';
    await seedCortex(
      cortex,
      [[
        { id: 'p1', ts: '2026-11-01T00:00:00.000Z' },
        { id: 'p2', ts: '2026-11-02T00:00:00.000Z', author: 'alice', origin_peer_id: 'peer-a' },
        { id: 'r1', ts: '2026-11-03T00:00:00.000Z' },
        { id: 'r2', ts: '2026-11-04T00:00:00.000Z' },
        { id: 'd1', ts: '2026-11-05T00:00:00.000Z' },
        { id: 's1', ts: '2026-11-06T00:00:00.000Z' },
        { id: 's2', ts: '2026-11-07T00:00:00.000Z' },
        { id: 's3', ts: '2026-11-08T00:00:00.000Z' },
        { id: 'ok', ts: '2026-11-09T00:00:00.000Z' },
      ]],
      { status: { r1: 'running', r2: 'running', d1: 'deferred', s1: 'permanently_skipped', s2: 'permanently_skipped', s3: 'permanently_skipped', ok: 'completed' } },
    );
    const db = getCortexDb(cortex);
    db.prepare("UPDATE memories SET compaction_skip_reason = 'retries-exhausted' WHERE id IN ('s1', 's2')").run();
    db.prepare("UPDATE memories SET compaction_skip_reason = 'content-fault' WHERE id = 's3'").run();
    const before = db.prepare('SELECT COUNT(*) AS n, SUM(compaction_status IS NULL) AS pending FROM memories').get();
    closeCortexDb(cortex);

    // No db passed: opens the index read-only, as `think doctor` does.
    const backlog = readCompactionBacklog(cortex, { author: 'me', peerId: 'peer-me' });
    expect(backlog).toEqual({
      cortex,
      permanentlySkipped: 3,
      skippedByReason: { 'retries-exhausted': 2, 'content-fault': 1, unrecorded: 0 },
      running: 2,
      deferred: 1,
      queued: 0,
      // p1, p2 pending + r1, r2, d1 not finished = 5; p2 is alice's.
      uncompacted: 5,
      uncompactedOwn: 4,
    });

    const after = getCortexDb(cortex).prepare('SELECT COUNT(*) AS n, SUM(compaction_status IS NULL) AS pending FROM memories').get();
    expect(after).toEqual(before);
  });
});

describe('compaction filter parsing', () => {
  it('parseDateBound: a bare date covers the whole UTC day', async () => {
    const { parseDateBound } = await import('../../src/lib/entry-filters.js');
    expect(parseDateBound('2026-11-01', 'since')).toBe('2026-11-01T00:00:00.000Z');
    expect(parseDateBound('2026-11-01', 'until')).toBe('2026-11-02T00:00:00.000Z');
    expect(parseDateBound('2026-11-01T12:30:00Z', 'until')).toBe('2026-11-01T12:30:00.000Z');
    expect(parseDateBound(' 2026-11-01T12:30:00+02:00 ', 'since')).toBe('2026-11-01T10:30:00.000Z');
  });

  it('rejects what it cannot parse, naming the flag', async () => {
    const { parseDateBound, parseLimit, EntryFilterError } = await import('../../src/lib/entry-filters.js');
    const { parseRetryReason } = await import('../../src/lib/compaction-filters.js');
    expect(() => parseDateBound('yesterday', 'since')).toThrow(EntryFilterError);
    expect(() => parseDateBound('yesterday', 'until')).toThrow(/--until/);
    expect(() => parseRetryReason('network')).toThrow(/retries-exhausted, content-fault, unrecorded/);
    expect(parseRetryReason(' Content-Fault ')).toBe('content-fault');
    expect(() => parseLimit('0', 100)).toThrow(/1 to 100/);
    expect(() => parseLimit('101', 100)).toThrow(EntryFilterError);
    expect(() => parseLimit('1.5', 100)).toThrow(EntryFilterError);
    expect(() => parseLimit('ten', 100)).toThrow(EntryFilterError);
    expect(parseLimit('100', 100)).toBe(100);
  });
});

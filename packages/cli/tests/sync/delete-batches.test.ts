/**
 * `delete-batch` / `restore-batch` L1 lines (think-cli#128): the line format,
 * how a peer applies them, and what a peer that predates them does.
 *
 * Coverage:
 *   - serialise / parse round trip, splitting at 500 ids per line
 *   - a line read from a shared cortex is validated and capped
 *   - applying a line is one transaction and idempotent (a re-read is a no-op)
 *   - a restore un-hides only what its batch still hides
 *   - out-of-order arrival: restore before delete, batch before the entry
 *   - the daemon pull loop applies both lines, keeps `source_ids` from the
 *     line, and still applies the older single-entry soft-delete line
 *   - readers on 3.9.0 or earlier skip both lines (same parsers, pinned here)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The pull loop embeds what it ingests; never load a model in tests.
vi.mock('../../src/lib/embed.js', () => ({
  default: vi.fn().mockResolvedValue(new Float32Array(384).fill(0)),
  EMBEDDING_MODEL_NAME: 'bge-small-en-v1.5-test',
}));

import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import {
  applyDeleteOp,
  batchDeletedAtFor,
  isBatchId,
  listDeleteBatches,
  newBatchId,
  parseDeleteOp,
  parseDeleteOpsJsonl,
  reapplyDeleteBatches,
  serializeDeleteBatch,
  serializeRestoreBatch,
  MAX_BATCH_LINE_IDS,
  type DeleteBatchOp,
  type RestoreBatchOp,
} from '../../src/lib/delete-batches.js';
import { parseMemoriesJsonl } from '../../src/lib/curator.js';
import { sourceIdsJsonFromLine } from '../../src/lib/l1-entry.js';
import { applyMemoryTombstone, parseTombstone, parseTombstonesJsonl } from '../../src/lib/memory-tombstones.js';

const CORTEX = 'delete-batches-test';
const BATCH = 'del-20261130-0a1b2c3d';
const T_DELETE = '2026-11-30T10:00:00.000Z';
const T_RESTORE = '2026-11-30T11:00:00.000Z';

let thinkHome: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.THINK_HOME;
  thinkHome = mkdtempSync(join(tmpdir(), 'think-delete-batches-test-'));
  process.env.THINK_HOME = thinkHome;
  const configDir = join(thinkHome, 'config');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ peerId: 'peer-b', cortex: { author: 'b' } }) + '\n', { mode: 0o600 });
  closeAllCortexDbs();
  getCortexDb(CORTEX);
});

afterEach(() => {
  closeAllCortexDbs();
  if (originalHome === undefined) delete process.env.THINK_HOME;
  else process.env.THINK_HOME = originalHome;
  rmSync(thinkHome, { recursive: true, force: true });
});

function db() {
  return getCortexDb(CORTEX);
}

function insert(id: string, deletedAt: string | null = null): void {
  db().prepare(`
    INSERT INTO memories
      (id, ts, author, content, source_ids, created_at, deleted_at,
       sync_version, origin_peer_id, embedding, embedding_model, activity_seq, kind, topics_json)
    VALUES (?, '2026-06-01T00:00:00.000Z', 'proxy', ?, '[]', '2026-06-01T00:00:00.000Z', ?, 1, 'peer-a', NULL, NULL, NULL, 'memory', NULL)
  `).run(id, `content of ${id}`, deletedAt);
}

function deletedAt(id: string): string | null | undefined {
  const row = db().prepare('SELECT deleted_at FROM memories WHERE id = ?').get(id) as { deleted_at: string | null } | undefined;
  return row === undefined ? undefined : row.deleted_at;
}

function del(ids: string[], batchId = BATCH, at = T_DELETE): DeleteBatchOp {
  return { kind: 'delete-batch', batchId, ids, deletedAt: at, author: 'a', originPeerId: 'peer-a', selector: 'author=proxy' };
}

function res(batchId = BATCH, ts = T_RESTORE): RestoreBatchOp {
  return { kind: 'restore-batch', batchId, ts, author: 'a', originPeerId: 'peer-a' };
}

describe('line format', () => {
  it('a batch id is del-<date>-<8 hex>', () => {
    const id = newBatchId(new Date('2026-11-30T23:59:59Z'));
    expect(id).toMatch(/^del-20261130-[0-9a-f]{8}$/);
    expect(isBatchId(id)).toBe(true);
    for (const bad of ['', 'del-2026113-0a1b2c3d', 'del-20261130-0A1B2C3D', 'del-20261130-0a1b2c3d/0', 42, null]) {
      expect(isBatchId(bad)).toBe(false);
    }
  });

  it('round-trips, and names entries without repeating their text', () => {
    const [{ id, line }] = serializeDeleteBatch(del(['e1', 'e2']));
    expect(id).toBe(`${BATCH}/0`);
    const obj = JSON.parse(line) as Record<string, unknown>;
    expect(obj).toEqual({
      kind: 'delete-batch', id: `${BATCH}/0`, batch_id: BATCH, ids: ['e1', 'e2'],
      ts: T_DELETE, deleted_at: T_DELETE, author: 'a', origin_peer_id: 'peer-a',
      reason: 'user_delete', selector: 'author=proxy',
    });
    expect(parseDeleteOp(obj)).toEqual(del(['e1', 'e2']));

    const restore = serializeRestoreBatch(res());
    expect(JSON.parse(restore.line)).toEqual({
      kind: 'restore-batch', id: `res-${BATCH}`, batch_id: BATCH, ts: T_RESTORE, author: 'a', origin_peer_id: 'peer-a',
    });
    expect(parseDeleteOp(JSON.parse(restore.line))).toEqual(res());
  });

  it('splits a large batch into lines of at most 500 ids', () => {
    const ids = Array.from({ length: MAX_BATCH_LINE_IDS + 3 }, (_, i) => `e${i}`);
    const lines = serializeDeleteBatch(del(ids));
    expect(lines.map((l) => l.id)).toEqual([`${BATCH}/0`, `${BATCH}/1`]);
    const parsed = parseDeleteOpsJsonl(lines.map((l) => l.line).join('\n'));
    expect(parsed.map((p) => (p as DeleteBatchOp).ids.length)).toEqual([MAX_BATCH_LINE_IDS, 3]);
  });

  it('validates and caps a line it did not write', () => {
    const base = JSON.parse(serializeDeleteBatch(del(['e1']))[0]!.line) as Record<string, unknown>;
    // Not a batch line, or a broken one: null, never a throw.
    expect(parseDeleteOp(null)).toBeNull();
    expect(parseDeleteOp([base])).toBeNull();
    expect(parseDeleteOp({ ...base, kind: 'memory' })).toBeNull();
    expect(parseDeleteOp({ ...base, batch_id: 'del-x' })).toBeNull();
    expect(parseDeleteOp({ ...base, deleted_at: 'not a date' })).toBeNull();
    expect(parseDeleteOp({ ...base, ids: 'e1' })).toBeNull();
    expect(parseDeleteOp({ ...base, ids: [] })).toBeNull();
    expect(parseDeleteOp({ kind: 'restore-batch', batch_id: BATCH })).toBeNull();

    // Ids that are not short strings are dropped; duplicates collapse; the list is capped.
    const noisy = parseDeleteOp({ ...base, ids: ['e1', 'e1', 7, '', 'x'.repeat(201), 'e2'] }) as DeleteBatchOp;
    expect(noisy.ids).toEqual(['e1', 'e2']);
    const huge = parseDeleteOp({ ...base, ids: Array.from({ length: 2000 }, (_, i) => `e${i}`) }) as DeleteBatchOp;
    expect(huge.ids).toHaveLength(MAX_BATCH_LINE_IDS);
    const longSelector = parseDeleteOp({ ...base, selector: 's'.repeat(5000) }) as DeleteBatchOp;
    expect(longSelector.selector).toHaveLength(300);

    expect(parseDeleteOpsJsonl('{"kind":"delete-batch", broken\n\nnot json at all')).toEqual([]);
  });
});

describe('applying a line', () => {
  it('hides every named entry it has, in one go, and records the batch', () => {
    for (const id of ['e1', 'e2', 'e3']) insert(id);
    const r = applyDeleteOp(db(), del(['e1', 'e2', 'not-here']));
    expect(r).toEqual({ deleted: 2, restored: 0 });
    expect(deletedAt('e1')).toBe(T_DELETE);
    expect(deletedAt('e2')).toBe(T_DELETE);
    expect(deletedAt('e3')).toBeNull();
    expect(listDeleteBatches(db(), 10)).toEqual([
      { batch_id: BATCH, deleted_at: T_DELETE, author: 'a', selector: 'author=proxy', restored_at: null, members: 3 },
    ]);
  });

  it('is all or nothing: a failure part-way leaves no trace', () => {
    for (const id of ['e1', 'e2']) insert(id);
    const realPrepare = db().prepare.bind(db());
    const spy = vi.spyOn(db(), 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('UPDATE memories SET deleted_at = ?')) throw new Error('disk full');
      return realPrepare(sql);
    });
    expect(() => applyDeleteOp(db(), del(['e1', 'e2']))).toThrow('disk full');
    spy.mockRestore();
    expect(deletedAt('e1')).toBeNull();
    expect(listDeleteBatches(db(), 10)).toEqual([]);
    expect((db().prepare('SELECT COUNT(*) AS n FROM delete_batch_members').get() as { n: number }).n).toBe(0);
  });

  it('a line read again does nothing: the pull loop re-reads a page on every commit', () => {
    for (const id of ['e1', 'e2']) insert(id);
    applyDeleteOp(db(), del(['e1', 'e2']));
    applyDeleteOp(db(), res());
    expect(deletedAt('e1')).toBeNull();
    // The page is read again, delete line first: nothing is hidden a second time.
    expect(applyDeleteOp(db(), del(['e1', 'e2']))).toEqual({ deleted: 0, restored: 0 });
    expect(applyDeleteOp(db(), res())).toEqual({ deleted: 0, restored: 0 });
    expect(deletedAt('e1')).toBeNull();
    expect(deletedAt('e2')).toBeNull();
  });

  it('a restore un-hides only what its own batch still hides', () => {
    insert('in-batch');
    insert('deleted-before', '2026-07-01T00:00:00.000Z');
    insert('other');
    applyDeleteOp(db(), del(['in-batch', 'deleted-before']));
    // Deleted again later by some other means: a different timestamp.
    insert('redeleted');
    applyDeleteOp(db(), del(['redeleted'], 'del-20261130-ffffffff', T_DELETE));
    db().prepare("UPDATE memories SET deleted_at = '2026-12-01T00:00:00.000Z' WHERE id = 'redeleted'").run();

    expect(applyDeleteOp(db(), res())).toEqual({ deleted: 0, restored: 1 });
    expect(deletedAt('in-batch')).toBeNull();
    expect(deletedAt('deleted-before')).toBe('2026-07-01T00:00:00.000Z');
    expect(applyDeleteOp(db(), res('del-20261130-ffffffff'))).toEqual({ deleted: 0, restored: 0 });
    expect(deletedAt('redeleted')).toBe('2026-12-01T00:00:00.000Z');
    expect(deletedAt('other')).toBeNull();
  });

  it('a restore cannot bring back an entry erased by think forget', () => {
    insert('e1');
    applyDeleteOp(db(), del(['e1']));
    applyMemoryTombstone(db(), { ids: ['e1'], ts: 'now', author: 'a', origin_peer_id: 'peer-a' });
    expect(applyDeleteOp(db(), res())).toEqual({ deleted: 0, restored: 0 });
    expect(deletedAt('e1')).toBeUndefined();
  });

  it('a restore that arrives before its batch keeps the batch from hiding anything', () => {
    insert('e1');
    applyDeleteOp(db(), res());
    expect(applyDeleteOp(db(), del(['e1']))).toEqual({ deleted: 0, restored: 0 });
    expect(deletedAt('e1')).toBeNull();
    expect(listDeleteBatches(db(), 10)[0]).toMatchObject({ batch_id: BATCH, deleted_at: T_DELETE, restored_at: T_RESTORE, members: 1 });
  });

  it('an entry that arrives after the batch naming it comes in hidden, until the batch is restored', () => {
    applyDeleteOp(db(), del(['late']));
    expect(batchDeletedAtFor(db(), 'late')).toBe(T_DELETE);
    expect(batchDeletedAtFor(db(), 'unrelated')).toBeNull();
    applyDeleteOp(db(), res());
    expect(batchDeletedAtFor(db(), 'late')).toBeNull();
  });
});

describe('reapplyDeleteBatches (after think reindex rewrites every row)', () => {
  it('rebuilds from the L1 lines: in-force batches hide, restored ones do not', () => {
    for (const id of ['a1', 'a2', 'b1']) insert(id);
    const ops = parseDeleteOpsJsonl([
      serializeDeleteBatch(del(['a1', 'a2']))[0]!.line,
      serializeDeleteBatch(del(['b1'], 'del-20261130-bbbbbbbb', '2026-11-30T10:30:00.000Z'))[0]!.line,
      serializeRestoreBatch(res()).line,
    ].join('\n'));

    expect(reapplyDeleteBatches(db(), ops)).toEqual({ deleted: 1, restored: 0 });
    expect(deletedAt('a1')).toBeNull();
    expect(deletedAt('a2')).toBeNull();
    expect(deletedAt('b1')).toBe('2026-11-30T10:30:00.000Z');
  });

  it('keeps a batch made here that has not reached L1 yet', () => {
    insert('local-1');
    applyDeleteOp(db(), del(['local-1']));
    // Reindex rewrote the row from its original line: live again.
    db().prepare("UPDATE memories SET deleted_at = NULL WHERE id = 'local-1'").run();
    expect(reapplyDeleteBatches(db(), [])).toEqual({ deleted: 1, restored: 0 });
    expect(deletedAt('local-1')).toBe(T_DELETE);
  });

  it('does not un-delete an entry whose later single-entry delete line set another time', () => {
    insert('e1', '2026-12-05T00:00:00.000Z'); // what the row's last full line says after the rewrite
    const ops = parseDeleteOpsJsonl([serializeDeleteBatch(del(['e1']))[0]!.line, serializeRestoreBatch(res()).line].join('\n'));
    reapplyDeleteBatches(db(), ops);
    expect(deletedAt('e1')).toBe('2026-12-05T00:00:00.000Z');
  });
});

describe('daemon pull loop', () => {
  async function pull(files: Record<string, string>, commits: string[]): Promise<void> {
    const { PullLoop } = await import('../../src/daemon/pull-loop.js');
    const git = async (args: string[]): Promise<string> => {
      if (args[0] === 'fetch') return '';
      if (args[0] === 'rev-parse') return `head-${commits[commits.length - 1]}`;
      if (args[0] === 'rev-list') return commits.join('\n');
      if (args[0] === 'diff-tree') return 'p.jsonl';
      if (args[0] === 'show') return files[args[1]!] ?? '';
      return '';
    };
    const loop = new PullLoop(CORTEX, () => {});
    (loop as unknown as { _gitOverride: typeof git })._gitOverride = git;
    await (loop as unknown as { fetchAndIngest(): Promise<void> }).fetchAndIngest();
  }

  const entry = (id: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ id, ts: '2026-06-01T00:00:00.000Z', author: 'proxy', content: `content of ${id}`, ...extra });

  it('applies a batch line to entries it already has, and a restore line after it', async () => {
    const page1 = [entry('p1'), entry('p2'), entry('p3')].join('\n');
    const page2 = `${page1}\n${serializeDeleteBatch(del(['p1', 'p2']))[0]!.line}`;
    await pull({ 'c1:p.jsonl': page1, 'c2:p.jsonl': page2 }, ['c1', 'c2']);
    expect(deletedAt('p1')).toBe(T_DELETE);
    expect(deletedAt('p2')).toBe(T_DELETE);
    expect(deletedAt('p3')).toBeNull();
    // The batch line is not an entry: no row for it.
    expect(deletedAt(`${BATCH}/0`)).toBeUndefined();

    const page3 = `${page2}\n${serializeRestoreBatch(res()).line}`;
    await pull({ 'c3:p.jsonl': page3 }, ['c3']);
    expect(deletedAt('p1')).toBeNull();
    expect(deletedAt('p2')).toBeNull();

    // A later commit touches the page again: every line is re-read, nothing flips back.
    await pull({ 'c4:p.jsonl': `${page3}\n${entry('p4')}` }, ['c4']);
    expect(deletedAt('p1')).toBeNull();
    expect(deletedAt('p4')).toBeNull();
  });

  it('an entry read after the batch that names it is stored hidden', async () => {
    const page = [serializeDeleteBatch(del(['late-1']))[0]!.line, entry('late-1'), entry('free-1')].join('\n');
    await pull({ 'c1:p.jsonl': page }, ['c1']);
    expect(deletedAt('late-1')).toBe(T_DELETE);
    expect(deletedAt('free-1')).toBeNull();
  });

  it('still applies the single-entry soft-delete line', async () => {
    const page1 = entry('old-1');
    const page2 = `${page1}\n${entry('old-1', { deleted_at: '2026-08-01T00:00:00.000Z', tombstone_reason: 'user_delete' })}`;
    await pull({ 'c1:p.jsonl': page1, 'c2:p.jsonl': page2 }, ['c1', 'c2']);
    expect(deletedAt('old-1')).toBe('2026-08-01T00:00:00.000Z');
  });

  it('keeps the source ids the line carries (they were stored as [] through 3.9.0)', async () => {
    const page = [
      entry('gh-1', { source_ids: ['github:o/r:pr:63:merged'], episode_key: 'github:o/r#63' }),
      entry('plain-1'),
    ].join('\n');
    await pull({ 'c1:p.jsonl': page }, ['c1']);
    const stored = (id: string) =>
      (db().prepare('SELECT source_ids FROM memories WHERE id = ?').get(id) as { source_ids: string }).source_ids;
    expect(stored('gh-1')).toBe('["github:o/r:pr:63:merged"]');
    expect(stored('plain-1')).toBe('[]');
  });
});

describe('sourceIdsJsonFromLine', () => {
  it('keeps short strings and drops everything else', () => {
    expect(sourceIdsJsonFromLine(['github:o/r:pr:1:merged'])).toBe('["github:o/r:pr:1:merged"]');
    expect(sourceIdsJsonFromLine(undefined)).toBe('[]');
    expect(sourceIdsJsonFromLine('github:')).toBe('[]');
    expect(sourceIdsJsonFromLine(['a', 5, null, '', 'x'.repeat(301), 'b'])).toBe('["a","b"]');
    expect(JSON.parse(sourceIdsJsonFromLine(Array.from({ length: 50 }, (_, i) => `s${i}`)))).toHaveLength(20);
  });
});

describe('peers on 3.9.0 or earlier', () => {
  // Their readers are these same functions, unchanged by this work: the pull
  // loop needs a string `content` (`if (!content) return`), reindex and both
  // SyncAdapters go through parseMemoriesJsonl, and forget's parser needs
  // kind "tombstone". None of them can apply a batch line, and none throws.
  const lines = [serializeDeleteBatch(del(['e1', 'e2']))[0]!.line, serializeRestoreBatch(res()).line];

  it('neither line has a content field', () => {
    for (const line of lines) expect(JSON.parse(line)).not.toHaveProperty('content');
  });

  it('parseMemoriesJsonl (reindex, git and local-fs adapters) skips both lines', () => {
    const page = [JSON.stringify({ id: 'm1', ts: 't', author: 'a', content: 'kept' }), ...lines].join('\n');
    expect(parseMemoriesJsonl(page).map((m) => m.id)).toEqual(['m1']);
  });

  it('the forget parser does not take either line for a tombstone', () => {
    for (const line of lines) expect(parseTombstone(JSON.parse(line))).toBeNull();
    expect(parseTombstonesJsonl(lines.join('\n'))).toEqual([]);
  });
});

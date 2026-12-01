/**
 * Bulk `think delete` (think-cli#128): the daemon `delete_bulk`,
 * `delete_restore` and `delete_batches` endpoints.
 *
 * Coverage:
 *   - each selector, and selectors combined
 *   - a dry run writes nothing: not L2, not the outbox
 *   - a real run needs `expect`, and is refused when the selection changed
 *   - N entries become one transaction, ceil(N / 500) L1 lines, ONE push
 *   - only live `kind=memory` rows are selected
 *   - `--source` also matches entries whose source is only in the L1 line
 *   - restore by batch id; never resurrects a forgotten entry; leaves an
 *     entry deleted again since the batch alone
 *   - validation happens in the handler, not only in the CLI
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import {
  handleDeleteBatches,
  handleDeleteBulk,
  handleDeleteRestore,
} from '../../src/daemon/delete-bulk-handler.js';
import { handleDelete, handleForget } from '../../src/daemon/delete-handler.js';
import { pushDebouncer } from '../../src/daemon/push-debouncer.js';
import { MAX_BATCH_LINE_IDS } from '../../src/lib/delete-batches.js';

const CORTEX = 'delete-bulk-test';

let thinkHome: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.THINK_HOME;
  thinkHome = mkdtempSync(join(tmpdir(), 'think-delete-bulk-test-'));
  process.env.THINK_HOME = thinkHome;
  const configDir = join(thinkHome, 'config');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({ peerId: 'peer-me', cortex: { author: 'me', active: CORTEX } }) + '\n',
    { mode: 0o600 },
  );
  closeAllCortexDbs();
  // The handlers call pushDebouncer.notify(); never spawn a real git here.
  pushDebouncer._gitOverride = async () => '';
  getCortexDb(CORTEX);
});

afterEach(() => {
  vi.restoreAllMocks();
  pushDebouncer._gitOverride = undefined;
  closeAllCortexDbs();
  if (originalHome === undefined) delete process.env.THINK_HOME;
  else process.env.THINK_HOME = originalHome;
  rmSync(thinkHome, { recursive: true, force: true });
});

interface Seed {
  id: string;
  ts: string;
  author?: string;
  content?: string;
  source_ids?: string[];
  kind?: string;
  deleted_at?: string | null;
}

function seed(rows: Seed[]): void {
  const db = getCortexDb(CORTEX);
  const insert = db.prepare(`
    INSERT INTO memories
      (id, ts, author, content, source_ids, created_at, deleted_at,
       sync_version, origin_peer_id, embedding, embedding_model, activity_seq, kind, topics_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'peer-x', NULL, NULL, NULL, ?, NULL)
  `);
  for (const r of rows) {
    insert.run(
      r.id, r.ts, r.author ?? 'proxy', r.content ?? `content of ${r.id}`,
      JSON.stringify(r.source_ids ?? []), r.ts, r.deleted_at ?? null, r.kind ?? 'memory',
    );
  }
}

function deletedAt(id: string): string | null | undefined {
  const row = getCortexDb(CORTEX).prepare('SELECT deleted_at FROM memories WHERE id = ?').get(id) as
    { deleted_at: string | null } | undefined;
  return row === undefined ? undefined : row.deleted_at;
}

function outbox(): Record<string, unknown>[] {
  const rows = getCortexDb(CORTEX).prepare('SELECT line FROM l1_outbox ORDER BY id ASC').all() as { line: string }[];
  return rows.map((r) => JSON.parse(r.line) as Record<string, unknown>);
}

/** Everything a dry run must leave untouched, as one comparable value. */
function snapshot(): string {
  const db = getCortexDb(CORTEX);
  return JSON.stringify({
    memories: db.prepare('SELECT id, deleted_at FROM memories ORDER BY id').all(),
    outbox: db.prepare('SELECT entry_id, line FROM l1_outbox ORDER BY id').all(),
    batches: db.prepare('SELECT * FROM delete_batches ORDER BY batch_id').all(),
    members: db.prepare('SELECT * FROM delete_batch_members ORDER BY batch_id, id').all(),
  });
}

/** Preview, then run for real with the previewed count, as the CLI does. */
function runBulk(selectors: Record<string, unknown>) {
  const plan = handleDeleteBulk({ cortex: CORTEX, ...selectors, dry_run: true });
  return handleDeleteBulk({ cortex: CORTEX, ...selectors, expect: plan.selected });
}

const MIXED: Seed[] = [
  { id: 'gh-old', ts: '2026-06-10T00:00:00.000Z', author: 'proxy', source_ids: ['github:o/r:pr:1:merged'] },
  { id: 'gh-new', ts: '2026-11-10T00:00:00.000Z', author: 'proxy', source_ids: ['github:o/r:pr:2:merged'], content: 'PR 2 reverted the deploy change' },
  { id: 'slack-1', ts: '2026-06-20T00:00:00.000Z', author: 'proxy', source_ids: ['slack:C1:1700000000'] },
  { id: 'human-1', ts: '2026-06-15T00:00:00.000Z', author: 'alice', content: 'alice wrote about the deploy' },
  { id: 'retro-1', ts: '2026-06-16T00:00:00.000Z', author: 'proxy', kind: 'retro', source_ids: ['github:o/r:pr:9:merged'] },
  { id: 'gone-1', ts: '2026-06-17T00:00:00.000Z', author: 'proxy', deleted_at: '2026-07-01T00:00:00.000Z', source_ids: ['github:o/r:pr:8:merged'] },
];

describe('handleDeleteBulk: selection', () => {
  it('--author selects that author\'s live memories and nobody else\'s', () => {
    seed(MIXED);
    const plan = handleDeleteBulk({ cortex: CORTEX, author: 'proxy', dry_run: true });
    // The retro and the already-deleted row are never candidates.
    expect(plan.total_matching).toBe(3);
    expect(plan.by_author).toEqual([{ author: 'proxy', count: 3 }]);
    expect(plan.live_total).toBe(4);
  });

  it('--since and --until bound the range; a bare --until date includes that day', () => {
    seed(MIXED);
    const range = handleDeleteBulk({ cortex: CORTEX, since: '2026-06-15', until: '2026-06-20', dry_run: true });
    expect(range.sample.map((s) => s.id).sort()).toEqual(['human-1', 'slack-1']);
    expect(range.by_month).toEqual([{ month: '2026-06', count: 2 }]);
    expect(range.from).toBe('2026-06-15T00:00:00.000Z');
    expect(range.to).toBe('2026-06-20T00:00:00.000Z');
  });

  it('--source matches a prefix of any source id', () => {
    seed(MIXED);
    const plan = handleDeleteBulk({ cortex: CORTEX, source: 'github:', dry_run: true });
    expect(plan.sample.map((s) => s.id).sort()).toEqual(['gh-new', 'gh-old']);
    expect(handleDeleteBulk({ cortex: CORTEX, source: 'slack:', dry_run: true }).total_matching).toBe(1);
    expect(handleDeleteBulk({ cortex: CORTEX, source: 'linear:', dry_run: true }).total_matching).toBe(0);
  });

  it('selectors combine with each other and with --match', () => {
    seed(MIXED);
    const plan = handleDeleteBulk({
      cortex: CORTEX, author: 'proxy', source: 'github:', until: '2026-10-31', dry_run: true,
    });
    expect(plan.sample.map((s) => s.id)).toEqual(['gh-old']);
    expect(plan.selector).toBe('author=proxy source=github: until=2026-11-01T00:00:00.000Z');

    const matched = handleDeleteBulk({ cortex: CORTEX, since: '2026-01-01', match: 'deploy', dry_run: true });
    expect(matched.sample.map((s) => s.id).sort()).toEqual(['gh-new', 'human-1']);
  });

  it('--source also finds an entry whose source is only in its L1 line', () => {
    // The state a peer is in after pulling proxy entries on 3.9.0 or earlier:
    // the index row has no source ids, the cortex line does.
    seed([{ id: 'pulled-1', ts: '2026-06-10T00:00:00.000Z', author: 'proxy', source_ids: [] }]);
    const dir = join(thinkHome, 'repo', CORTEX);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '000001.jsonl'),
      JSON.stringify({ id: 'pulled-1', ts: '2026-06-10T00:00:00.000Z', author: 'proxy', content: 'x', source_ids: ['github:o/r:pr:5:merged'] }) + '\n',
    );
    expect(handleDeleteBulk({ cortex: CORTEX, source: 'github:', dry_run: true }).total_matching).toBe(1);
    expect(handleDeleteBulk({ cortex: CORTEX, source: 'slack:', dry_run: true }).total_matching).toBe(0);
  });

  it('--limit takes the oldest and reports how many match in all', () => {
    seed(MIXED);
    const plan = handleDeleteBulk({ cortex: CORTEX, author: 'proxy', limit: 2, dry_run: true });
    expect(plan.total_matching).toBe(3);
    expect(plan.selected).toBe(2);
    expect(plan.sample.map((s) => s.id)).toEqual(['gh-old', 'slack-1']);
  });
});

describe('handleDeleteBulk: dry run and confirmation', () => {
  it('a dry run writes nothing to the index, the batch tables or the outbox', () => {
    seed(MIXED);
    const notify = vi.spyOn(pushDebouncer, 'notify');
    const before = snapshot();
    const plan = handleDeleteBulk({ cortex: CORTEX, author: 'proxy', dry_run: true });
    expect(plan.dry_run).toBe(true);
    expect(plan.deleted).toBe(0);
    expect(plan.batch_id).toBeNull();
    expect(snapshot()).toBe(before);
    expect(notify).not.toHaveBeenCalled();
  });

  it('a real run without the previewed count is refused, and changes nothing', () => {
    seed(MIXED);
    const before = snapshot();
    expect(() => handleDeleteBulk({ cortex: CORTEX, author: 'proxy' })).toThrow(/needs 'expect'/);
    expect(snapshot()).toBe(before);
  });

  it('is refused when the selection changed since the preview', () => {
    seed(MIXED);
    const plan = handleDeleteBulk({ cortex: CORTEX, author: 'proxy', dry_run: true });
    seed([{ id: 'late', ts: '2026-11-20T00:00:00.000Z', author: 'proxy' }]);
    const before = snapshot();
    expect(() => handleDeleteBulk({ cortex: CORTEX, author: 'proxy', expect: plan.selected })).toThrow(
      /selection changed since it was previewed \(3 entries then, 4 now\)/,
    );
    expect(snapshot()).toBe(before);
  });

  it('a selection that matches nothing is an empty result, not an error', () => {
    seed(MIXED);
    const r = handleDeleteBulk({ cortex: CORTEX, author: 'nobody' });
    expect(r).toMatchObject({ total_matching: 0, selected: 0, deleted: 0, batch_id: null });
  });
});

describe('handleDeleteBulk: validation in the handler', () => {
  it('needs a cortex that exists', () => {
    expect(() => handleDeleteBulk({ author: 'proxy' })).toThrow(/cortex/);
    expect(() => handleDeleteBulk({ cortex: 'no-such-cortex', author: 'proxy' })).toThrow(/not found/);
  });

  it('needs at least one bulk selector: --match alone is not one', () => {
    expect(() => handleDeleteBulk({ cortex: CORTEX, dry_run: true })).toThrow(/at least one of --author/);
    expect(() => handleDeleteBulk({ cortex: CORTEX, match: 'x', dry_run: true })).toThrow(/at least one of --author/);
  });

  it('rejects a blank value instead of treating it as "everything"', () => {
    seed(MIXED);
    for (const key of ['author', 'source', 'since', 'until', 'match']) {
      for (const blank of ['', '   ']) {
        expect(() => handleDeleteBulk({ cortex: CORTEX, author: 'proxy', [key]: blank, dry_run: true }))
          .toThrow(new RegExp(`--${key} needs a value`));
      }
    }
    expect(() => handleDeleteBulk({ cortex: CORTEX, author: 42, dry_run: true })).toThrow(/--author needs a value/);
  });

  it('rejects bad dates, a reversed range and a limit out of bounds', () => {
    expect(() => handleDeleteBulk({ cortex: CORTEX, since: 'yesterday', dry_run: true })).toThrow(/--since must be a date/);
    expect(() => handleDeleteBulk({ cortex: CORTEX, since: '2026-06-02', until: '2026-06-01T00:00:00Z', dry_run: true }))
      .toThrow(/--since must be earlier than --until/);
    expect(() => handleDeleteBulk({ cortex: CORTEX, author: 'p', limit: 0, dry_run: true })).toThrow(/--limit/);
    expect(() => handleDeleteBulk({ cortex: CORTEX, author: 'p', limit: 10_001, dry_run: true })).toThrow(/--limit/);
  });
});

describe('handleDeleteBulk: one batch', () => {
  it('hides the selection, writes one line and notifies the push once', () => {
    seed(MIXED);
    const notify = vi.spyOn(pushDebouncer, 'notify');

    const r = runBulk({ author: 'proxy', source: 'github:' });

    expect(r.deleted).toBe(2);
    expect(r.batch_id).toMatch(/^del-\d{8}-[0-9a-f]{8}$/);
    expect(r.lines).toBe(1);
    expect(deletedAt('gh-old')).not.toBeNull();
    expect(deletedAt('gh-new')).not.toBeNull();
    // Untouched: another source, another author, a retro, an earlier delete.
    expect(deletedAt('slack-1')).toBeNull();
    expect(deletedAt('human-1')).toBeNull();
    expect(deletedAt('retro-1')).toBeNull();
    expect(deletedAt('gone-1')).toBe('2026-07-01T00:00:00.000Z');

    const lines = outbox();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      kind: 'delete-batch',
      id: `${r.batch_id}/0`,
      batch_id: r.batch_id,
      ids: ['gh-old', 'gh-new'],
      author: 'me',
      origin_peer_id: 'peer-me',
      reason: 'user_delete',
      selector: 'author=proxy source=github:',
    });
    // The line names entries; it never repeats their text.
    expect(lines[0]).not.toHaveProperty('content');
    expect(lines[0]['deleted_at']).toBe(deletedAt('gh-old'));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(CORTEX);
  });

  it('N entries are ceil(N / 500) lines in one outbox write, and still one push', () => {
    const n = MAX_BATCH_LINE_IDS * 2 + 7;
    seed(Array.from({ length: n }, (_, i) => ({
      id: `e-${String(i).padStart(5, '0')}`,
      ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    })));
    const notify = vi.spyOn(pushDebouncer, 'notify');

    const r = runBulk({ author: 'proxy' });

    expect(r.deleted).toBe(n);
    expect(r.lines).toBe(3);
    const lines = outbox();
    expect(lines.map((l) => (l['ids'] as string[]).length)).toEqual([MAX_BATCH_LINE_IDS, MAX_BATCH_LINE_IDS, 7]);
    expect(new Set(lines.map((l) => l['batch_id']))).toEqual(new Set([r.batch_id]));
    expect(lines.map((l) => l['id'])).toEqual([`${r.batch_id}/0`, `${r.batch_id}/1`, `${r.batch_id}/2`]);
    const live = getCortexDb(CORTEX).prepare('SELECT COUNT(*) AS n FROM memories WHERE deleted_at IS NULL').get() as { n: number };
    expect(live.n).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('with a limit, hides the oldest and leaves the rest for another run', () => {
    seed(MIXED);
    const r = runBulk({ author: 'proxy', limit: 2 });
    expect(r.deleted).toBe(2);
    expect(r.total_matching).toBe(3);
    expect(deletedAt('gh-old')).not.toBeNull();
    expect(deletedAt('slack-1')).not.toBeNull();
    expect(deletedAt('gh-new')).toBeNull();
  });

  it('lists the batch with its selector and size', () => {
    seed(MIXED);
    const r = runBulk({ author: 'proxy' });
    const { batches } = handleDeleteBatches({ cortex: CORTEX });
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      batch_id: r.batch_id, author: 'me', selector: 'author=proxy', members: 3, restored_at: null,
    });
  });
});

describe('handleDeleteRestore', () => {
  it('makes the batch\'s entries visible again and queues one restore line', () => {
    seed(MIXED);
    const r = runBulk({ author: 'proxy' });
    const notify = vi.spyOn(pushDebouncer, 'notify');

    const restored = handleDeleteRestore({ cortex: CORTEX, batch_id: r.batch_id });

    expect(restored).toMatchObject({ known: true, alreadyRestored: false, restored: 3, forgotten: 0, unchanged: 0, members: 3 });
    for (const id of ['gh-old', 'gh-new', 'slack-1']) expect(deletedAt(id)).toBeNull();
    // An entry deleted before the batch was never part of it.
    expect(deletedAt('gone-1')).toBe('2026-07-01T00:00:00.000Z');

    const lines = outbox();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ kind: 'restore-batch', id: `res-${r.batch_id}`, batch_id: r.batch_id, author: 'me' });
    expect(lines[1]).not.toHaveProperty('ids');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(handleDeleteBatches({ cortex: CORTEX }).batches[0]!.restored_at).not.toBeNull();
  });

  it('restoring twice changes nothing the second time and queues nothing', () => {
    seed(MIXED);
    const r = runBulk({ author: 'proxy' });
    handleDeleteRestore({ cortex: CORTEX, batch_id: r.batch_id });
    const again = handleDeleteRestore({ cortex: CORTEX, batch_id: r.batch_id });
    expect(again).toMatchObject({ known: true, alreadyRestored: true, restored: 0 });
    expect(outbox()).toHaveLength(2);
  });

  it('never brings back an entry erased by think forget', () => {
    seed(MIXED);
    const r = runBulk({ author: 'proxy' });
    handleForget({ cortex: CORTEX, id: 'gh-old' });
    expect(deletedAt('gh-old')).toBeUndefined();

    const restored = handleDeleteRestore({ cortex: CORTEX, batch_id: r.batch_id });

    expect(restored).toMatchObject({ restored: 2, forgotten: 1, unchanged: 0, members: 3 });
    expect(deletedAt('gh-old')).toBeUndefined();
    const count = getCortexDb(CORTEX).prepare("SELECT COUNT(*) AS n FROM memories WHERE id = 'gh-old'").get() as { n: number };
    expect(count.n).toBe(0);
  });

  it('leaves alone an entry that was deleted again after the batch', () => {
    seed(MIXED);
    const first = runBulk({ author: 'proxy', source: 'github:' });
    // Restore, then delete one of them again by id: a separate, later delete.
    handleDeleteRestore({ cortex: CORTEX, batch_id: first.batch_id });
    handleDelete({ cortex: CORTEX, id: 'gh-old' });
    const second = runBulk({ author: 'proxy', source: 'github:' });
    expect(second.deleted).toBe(1); // gh-new only: gh-old is already deleted

    const restored = handleDeleteRestore({ cortex: CORTEX, batch_id: second.batch_id });

    expect(restored).toMatchObject({ restored: 1, members: 1 });
    expect(deletedAt('gh-new')).toBeNull();
    expect(deletedAt('gh-old')).not.toBeNull();
  });

  it('says so for a batch this machine does not know, and validates the id', () => {
    expect(handleDeleteRestore({ cortex: CORTEX, batch_id: 'del-20260101-0123abcd' })).toMatchObject({ known: false });
    expect(outbox()).toHaveLength(0);
    for (const bad of [undefined, '', 'nope', 'del-2026-01', "del-20260101-0123abcd' OR 1=1"]) {
      expect(() => handleDeleteRestore({ cortex: CORTEX, batch_id: bad })).toThrow(/batch_id/);
    }
  });
});

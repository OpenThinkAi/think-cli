/**
 * AGT-2860 (think 4.0, D-32): retros are retired. Upgrading turns every
 * stored retro into an ordinary memory (migration 26), so recall returns it
 * as one — content and the `repo:<context>` topic untouched.
 *
 * The fixture is an index last migrated before 26 (as left by an earlier 4.0
 * release candidate) holding a live retro, a soft-deleted retro, a memory and
 * an event. Everything runs in a temp THINK_HOME.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { getCortexDb, closeAllCortexDbs, migrations } from '../../src/db/engrams.js';
import { runMigrations } from '../../src/db/migrate.js';
import { getIndexDbPath } from '../../src/lib/paths.js';
import { EMBEDDING_MODEL_NAME } from '../../src/lib/embed.js';
import * as embedModule from '../../src/lib/embed.js';
import { handleRecall } from '../../src/daemon/recall.js';

const CORTEX = 'retros-become-memories';

function axis(pos: number): Float32Array {
  const v = new Float32Array(3);
  v[pos % 3] = 1.0;
  return v;
}

function blob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
}

function buildPre26Index(): void {
  const dbPath = getIndexDbPath(CORTEX);
  mkdirSync(dirname(dbPath), { recursive: true });
  const old = new DatabaseSync(dbPath);
  runMigrations(old, migrations.filter((m) => m.version < 26));
  const ins = old.prepare(
    `INSERT INTO memories (id, ts, author, content, source_ids, created_at, sync_version,
                           embedding, embedding_model, deleted_at, kind, topics_json, occurrences)
     VALUES (?, ?, 'alice', ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const ts = '2026-06-01T00:00:00.000Z';
  ins.run('retro-live', ts, 'run migrations in a transaction', ts, 7, blob(axis(0)), EMBEDDING_MODEL_NAME,
    null, 'retro', '["repo:think-cli"]', 3);
  ins.run('retro-dead', ts, 'a retracted lesson', ts, 8, blob(axis(0)), EMBEDDING_MODEL_NAME,
    '2026-07-01T00:00:00.000Z', 'retro', '[]', 1);
  ins.run('mem', ts, 'a migration memory', ts, 9, blob(axis(0)), EMBEDDING_MODEL_NAME,
    null, 'memory', '[]', null);
  ins.run('evt', ts, 'shipped the migration', ts, 10, blob(axis(0)), EMBEDDING_MODEL_NAME,
    null, 'event', '[]', null);
  old.close();
}

describe('retros become ordinary memories on upgrade (AGT-2860)', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-retros-become-memories-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
    buildPre26Index();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('converts every retro row to kind=memory and leaves everything else as it was', () => {
    const db = getCortexDb(CORTEX);
    const rows = db
      .prepare('SELECT id, kind, content, topics_json, sync_version, deleted_at FROM memories ORDER BY id')
      .all() as Record<string, unknown>[];
    const byId = new Map(rows.map((r) => [r.id as string, r]));

    expect(byId.get('retro-live')).toMatchObject({
      kind: 'memory',
      content: 'run migrations in a transaction',
      topics_json: '["repo:think-cli"]',
      // Local index change only: nothing is queued for sync.
      sync_version: 7,
      deleted_at: null,
    });
    expect(byId.get('retro-dead')).toMatchObject({ kind: 'memory', deleted_at: '2026-07-01T00:00:00.000Z' });
    expect(byId.get('mem')!.kind).toBe('memory');
    expect(byId.get('evt')!.kind).toBe('event');
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM memories WHERE kind = 'retro'").get() as { n: number }).n,
    ).toBe(0);
  });

  it('recall returns a stored retro as a memory, with its repo topic', async () => {
    vi.spyOn(embedModule, 'default').mockResolvedValue(axis(0));

    for (const params of [{}, { kind: 'memory' }, { topic: 'repo:think-cli' }]) {
      const results = await handleRecall({ cortex: CORTEX, query: 'migrations', ...params });
      const retro = results.find((r) => r.id === 'retro-live');
      expect(retro, JSON.stringify(params)).toBeDefined();
      expect(retro!.kind).toBe('memory');
      expect(retro!.topics).toEqual(['repo:think-cli']);
    }
  });
});

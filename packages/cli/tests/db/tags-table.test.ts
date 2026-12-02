/**
 * AGT-2836: the tags table (migration v24). Local only (D-31); one row is one
 * search attached to one memory (D-5); tagging never modifies memories (D-6).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { getCortexDb, closeAllCortexDbs, migrations } from '../../src/db/engrams.js';
import { runMigrations } from '../../src/db/migrate.js';
import { getIndexDbPath } from '../../src/lib/paths.js';
import { insertTag } from '../../src/db/tag-queries.js';

const VEC = new Float32Array([0.6, 0.8, 0]);

describe('tags table (AGT-2836)', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-tags-table-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
  });

  afterEach(() => {
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('creates tags with the search text, embedding, model, memory id, time and source', () => {
    const db = getCortexDb('schema');
    const cols = (db.prepare('PRAGMA table_info(tags)').all() as { name: string }[]).map(c => c.name);
    expect(cols).toEqual(['id', 'query', 'embedding', 'embedding_model', 'memory_id', 'created_at', 'source']);
    const v = db.prepare('SELECT MAX(version) AS v FROM _migrations').get() as { v: number };
    expect(v.v).toBeGreaterThanOrEqual(24);
  });

  it('indexes memory_id', () => {
    const db = getCortexDb('index');
    const idx = db.prepare('PRAGMA index_list(tags)').all() as { name: string }[];
    expect(idx.map(i => i.name)).toContain('idx_tags_memory_id');
    const idxCols = db.prepare('PRAGMA index_info(idx_tags_memory_id)').all() as { name: string }[];
    expect(idxCols.map(c => c.name)).toEqual(['memory_id']);
  });

  it('accepts live and backfill sources and rejects anything else', () => {
    const db = getCortexDb('source');
    const a = insertTag('source', { query: 'q', embedding: VEC, embeddingModel: 'm', memoryId: 'mem-1', source: 'live' });
    const b = insertTag('source', { query: 'q', embedding: VEC, embeddingModel: 'm', memoryId: 'mem-1', source: 'backfill' });
    expect(b).not.toBe(a);
    expect(() =>
      db.prepare(
        "INSERT INTO tags (query, embedding, embedding_model, memory_id, created_at, source) VALUES ('q', x'00', 'm', 'x', 't', 'synced')",
      ).run(),
    ).toThrow();

    const row = db.prepare('SELECT query, embedding, embedding_model, memory_id, source FROM tags WHERE id = ?').get(a) as {
      query: string; embedding: Uint8Array; embedding_model: string; memory_id: string; source: string;
    };
    expect(row).toMatchObject({ query: 'q', embedding_model: 'm', memory_id: 'mem-1', source: 'live' });
    expect(Array.from(new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4)))
      .toEqual(Array.from(VEC));
  });

  it('upgrades an index last migrated by 3.11.1 (v23) with its memories unchanged', () => {
    const cortex = 'upgrade';
    const dbPath = getIndexDbPath(cortex);
    mkdirSync(dirname(dbPath), { recursive: true });
    const old = new DatabaseSync(dbPath);
    runMigrations(old, migrations.filter(m => m.version <= 23));
    expect((old.prepare("SELECT name FROM sqlite_master WHERE name = 'tags'").all()).length).toBe(0);
    old.prepare(
      `INSERT INTO memories (id, ts, author, content, source_ids, created_at, sync_version, embedding, embedding_model)
       VALUES ('m-1', '2026-01-01T00:00:00Z', 'alice', 'kept as is', '[]', '2026-01-01T00:00:00Z', 7, x'0102', 'model')`,
    ).run();
    const before = old.prepare('SELECT * FROM memories ORDER BY id').all();
    old.close();

    const db = getCortexDb(cortex);
    const v = db.prepare('SELECT MAX(version) AS v FROM _migrations').get() as { v: number };
    expect(v.v).toBeGreaterThanOrEqual(24);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'tags'").all()).toHaveLength(1);
    expect(db.prepare('SELECT * FROM memories ORDER BY id').all()).toEqual(before);
  });

  it('a tag write produces no line for the cortex and leaves memories untouched', () => {
    const cortex = 'no-line';
    const db = getCortexDb(cortex);
    db.prepare(
      `INSERT INTO memories (id, ts, author, content, source_ids, created_at, sync_version)
       VALUES ('m-1', '2026-01-01T00:00:00Z', 'alice', 'tagged memory', '[]', '2026-01-01T00:00:00Z', 3)`,
    ).run();
    const memoriesBefore = db.prepare('SELECT * FROM memories').all();
    const maxSyncBefore = db.prepare('SELECT MAX(sync_version) AS s FROM memories').get();

    insertTag(cortex, { query: 'what did we decide', embedding: VEC, embeddingModel: 'm', memoryId: 'm-1', source: 'live' });

    // No L1 line queued for the cortex branch / adapters.
    expect(db.prepare('SELECT COUNT(*) AS n FROM l1_outbox').get()).toEqual({ n: 0 });
    // Memories (and the sync_version cursor the adapters push from) are unchanged.
    expect(db.prepare('SELECT * FROM memories').all()).toEqual(memoriesBefore);
    expect(db.prepare('SELECT MAX(sync_version) AS s FROM memories').get()).toEqual(maxSyncBefore);
    expect(db.prepare('SELECT COUNT(*) AS n FROM tags').get()).toEqual({ n: 1 });
  });
});

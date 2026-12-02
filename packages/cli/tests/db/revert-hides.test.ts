/**
 * AGT-2856 (think 4.0, D-1/D-28/D-37/D-39): upgrading reverts every hide,
 * discards held hide proposals, and the daemon re-embeds entries whose
 * embeddings were cleared while hidden.
 *
 * The fixture mimics an index last migrated by 3.11.1 (v23): live rows,
 * a fresh hide that kept its embedding, an old hide whose embedding the
 * 14-day prune cleared, a tombstoned row with no embedding, and held
 * proposals. Everything runs in a temp THINK_HOME.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { getCortexDb, closeAllCortexDbs, migrations } from '../../src/db/engrams.js';
import { runMigrations } from '../../src/db/migrate.js';
import { getIndexDbPath } from '../../src/lib/paths.js';
import { searchVectors } from '../../src/lib/search-vectors.js';
import { EMBEDDING_MODEL_NAME } from '../../src/lib/embed.js';
import {
  embedMissingEmbeddings,
  startEmbeddingBackfill,
} from '../../src/daemon/embedding-backfill.js';
import { reindexingCortexes } from '../../src/daemon/embed-model-check.js';

vi.mock('../../src/daemon/log.js', () => ({ daemonLog: vi.fn() }));

const DIM = 4;

/** A deterministic unit vector per text, so search can be checked exactly. */
function vecFor(text: string): Float32Array {
  const v = new Float32Array(DIM);
  for (let i = 0; i < text.length; i++) v[text.charCodeAt(i) % DIM] += 1;
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

function blob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
}

const fakeEmbed = async (text: string): Promise<Float32Array> => vecFor(text);

/** Build a 3.11.1-shaped (v23) index with hides, cleared embeddings and proposals. */
function build311Index(cortex: string): void {
  const dbPath = getIndexDbPath(cortex);
  mkdirSync(dirname(dbPath), { recursive: true });
  const old = new DatabaseSync(dbPath);
  runMigrations(old, migrations.filter((m) => m.version <= 23));
  const ins = old.prepare(
    `INSERT INTO memories (id, ts, author, content, source_ids, created_at, sync_version,
                           embedding, embedding_model, deleted_at, superseded_at, superseded_by)
     VALUES (?, ?, 'alice', ?, '[]', ?, ?, ?, ?, ?, ?, ?)`,
  );
  const ts = '2026-01-01T00:00:00Z';
  const e = (t: string) => blob(vecFor(t));
  ins.run('live', ts, 'live memory', ts, 1, e('live memory'), EMBEDDING_MODEL_NAME, null, null, null);
  ins.run('rewrite', ts, 'the rewrite', ts, 2, e('the rewrite'), EMBEDDING_MODEL_NAME, null, null, null);
  ins.run('fresh-hide', ts, 'fresh hidden', ts, 3, e('fresh hidden'), EMBEDDING_MODEL_NAME, null, '2026-11-28T00:00:00Z', 'rewrite');
  ins.run('old-hide', ts, 'zzzz old hidden', ts, 4, null, null, null, '2026-06-01T00:00:00Z', 'rewrite');
  ins.run('dead', ts, 'deleted memory', ts, 5, null, null, '2026-02-01T00:00:00Z', null, null);
  const prop = old.prepare(
    'INSERT INTO supersession_proposals (target_id, superseded_by, raw_id, proposed_at) VALUES (?, ?, ?, ?)',
  );
  prop.run('live', 'rewrite', 'raw-1', ts);
  prop.run('old-hide', 'rewrite', 'raw-2', ts);
  old.close();
}

type Row = Record<string, unknown>;
const contentCols = 'id, ts, author, content, created_at, sync_version, deleted_at';

describe('upgrade reverts every hide (AGT-2856)', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-revert-hides-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
    reindexingCortexes.clear();
  });

  afterEach(() => {
    closeAllCortexDbs();
    reindexingCortexes.clear();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('clears every hide and discards held proposals, deleting no memory and bumping no sync_version', () => {
    build311Index('up');
    const raw = new DatabaseSync(getIndexDbPath('up'));
    const before = raw.prepare(`SELECT ${contentCols} FROM memories ORDER BY id`).all() as Row[];
    raw.close();

    const db = getCortexDb('up');

    expect((db.prepare('SELECT MAX(version) AS v FROM _migrations').get() as { v: number }).v).toBeGreaterThanOrEqual(25);
    expect(db.prepare(
      'SELECT COUNT(*) AS n FROM memories WHERE superseded_at IS NOT NULL OR superseded_by IS NOT NULL',
    ).get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM supersession_proposals').get()).toEqual({ n: 0 });
    // Same rows, same content, same sync_version: the revert is local only.
    expect(db.prepare(`SELECT ${contentCols} FROM memories ORDER BY id`).all()).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) AS n FROM l1_outbox').get()).toEqual({ n: 0 });
  });

  it('is idempotent: opening again and re-running the step changes nothing', () => {
    build311Index('again');
    const db = getCortexDb('again');
    const after = db.prepare('SELECT * FROM memories ORDER BY id').all();
    closeAllCortexDbs();

    const db2 = getCortexDb('again');
    expect(db2.prepare('SELECT * FROM memories ORDER BY id').all()).toEqual(after);
    const v25 = migrations.find((m) => m.version === 25)!;
    v25.up(db2);
    expect(db2.prepare('SELECT * FROM memories ORDER BY id').all()).toEqual(after);
  });

  it('an interrupted upgrade leaves the index as it was, and the next open completes it', () => {
    build311Index('interrupt');
    const dbPath = getIndexDbPath('interrupt');
    const raw = new DatabaseSync(dbPath);
    const broken = migrations.map((m) =>
      m.version === 25 ? { version: 25, up: (d: DatabaseSync) => { m.up(d); throw new Error('killed'); } } : m,
    );
    expect(() => runMigrations(raw, broken)).toThrow(/killed/);
    // Rolled back: the hides and the proposals are still there.
    expect(raw.prepare('SELECT COUNT(*) AS n FROM memories WHERE superseded_at IS NOT NULL').get()).toEqual({ n: 2 });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM supersession_proposals').get()).toEqual({ n: 2 });
    raw.close();

    const db = getCortexDb('interrupt');
    expect(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE superseded_at IS NOT NULL').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM supersession_proposals').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM memories').get()).toEqual({ n: 5 });
  });

  it('re-embeds the entry whose embedding was cleared while hidden, and it then appears in search', async () => {
    build311Index('reembed');
    const db = getCortexDb('reembed');
    const q = vecFor('zzzz old hidden');
    expect(searchVectors('reembed', q, 10).map((r) => r.id)).not.toContain('old-hide');
    const syncBefore = db.prepare('SELECT id, sync_version FROM memories ORDER BY id').all();

    const r = await embedMissingEmbeddings('reembed', { embedFn: fakeEmbed });

    expect(r).toEqual({ embedded: 1, failed: 0, stoppedEarly: false });
    const row = db.prepare('SELECT embedding, embedding_model FROM memories WHERE id = ?').get('old-hide') as {
      embedding: Uint8Array | null; embedding_model: string | null;
    };
    expect(row.embedding).not.toBeNull();
    expect(row.embedding_model).toBe(EMBEDDING_MODEL_NAME);
    expect(searchVectors('reembed', q, 1)[0]?.id).toBe('old-hide');
    // A tombstoned row stays without an embedding; nothing is synced.
    expect(db.prepare("SELECT embedding FROM memories WHERE id = 'dead'").get()).toEqual({ embedding: null });
    expect(db.prepare('SELECT id, sync_version FROM memories ORDER BY id').all()).toEqual(syncBefore);

    // Running again finds nothing to do.
    expect(await embedMissingEmbeddings('reembed', { embedFn: fakeEmbed })).toEqual({ embedded: 0, failed: 0, stoppedEarly: false });
  });

  it('can be stopped mid-pass and carries on from what is still missing', async () => {
    const db = getCortexDb('resume');
    const ins = db.prepare(
      `INSERT INTO memories (id, ts, author, content, source_ids, created_at) VALUES (?, '2026-01-01T00:00:00Z', 'a', ?, '[]', '2026-01-01T00:00:00Z')`,
    );
    for (let i = 0; i < 6; i++) ins.run(`m-${i}`, `memory ${i}`);

    let calls = 0;
    const first = await embedMissingEmbeddings('resume', { embedFn: fakeEmbed, shouldStop: () => calls++ >= 3 });
    expect(first.stoppedEarly).toBe(true);
    expect(first.embedded).toBe(3);

    const second = await embedMissingEmbeddings('resume', { embedFn: fakeEmbed });
    expect(second).toEqual({ embedded: 3, failed: 0, stoppedEarly: false });
    expect(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE embedding IS NULL').get()).toEqual({ n: 0 });
  });

  it('gives up after repeated embed failures, leaving rows as they were', async () => {
    const db = getCortexDb('fail');
    const ins = db.prepare(
      `INSERT INTO memories (id, ts, author, content, source_ids, created_at) VALUES (?, '2026-01-01T00:00:00Z', 'a', ?, '[]', '2026-01-01T00:00:00Z')`,
    );
    for (let i = 0; i < 8; i++) ins.run(`m-${i}`, `memory ${i}`);

    const r = await embedMissingEmbeddings('fail', { embedFn: async () => { throw new Error('no model'); } });
    expect(r).toEqual({ embedded: 0, failed: 5, stoppedEarly: true });
    expect(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE embedding IS NULL').get()).toEqual({ n: 8 });
  });

  it('the daemon backfill skips a cortex being reindexed and covers the rest, active first', async () => {
    build311Index('active');
    build311Index('other');
    build311Index('busy');
    getCortexDb('active'); getCortexDb('other'); getCortexDb('busy');
    reindexingCortexes.add('busy');

    const seen: string[] = [];
    const handle = startEmbeddingBackfill(Promise.resolve(), 'other', {
      listCortexes: () => ['active', 'busy', 'other'],
      embedFn: async (t) => { seen.push(t); return vecFor(t); },
    });
    await handle.done;

    const missing = (c: string) =>
      (getCortexDb(c).prepare("SELECT embedding FROM memories WHERE id = 'old-hide'").get() as { embedding: unknown }).embedding;
    expect(missing('other')).not.toBeNull();
    expect(missing('active')).not.toBeNull();
    expect(missing('busy')).toBeNull();
    expect(seen).toHaveLength(2);
  });
});

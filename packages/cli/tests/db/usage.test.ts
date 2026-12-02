import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { getUsageDb, closeUsageDb, pruneRetroSurfacings } from '../../src/db/usage-db.js';

const cortex = 'usage-test';

/** Insert a surfacing row directly so all fields are deterministic. */
function insertSurfacing(opts: {
  retroId: string;
  query?: string;
  surfacedAt: string;
  source?: string;
  score?: number | null;
  sessionId?: string | null;
  sessionSeq?: number | null;
}): void {
  const db = getUsageDb();
  db.prepare(
    `INSERT INTO retro_surfacings (retro_id, cortex, query, surfaced_at, score, source, session_id, session_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.retroId,
    cortex,
    opts.query ?? 'q',
    opts.surfacedAt,
    opts.score ?? 0.5,
    opts.source ?? 'recall',
    opts.sessionId ?? null,
    opts.sessionSeq ?? null,
  );
}

describe('usage telemetry', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-usage-test-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
    closeUsageDb();
    getCortexDb(cortex);
  });

  afterEach(() => {
    closeAllCortexDbs();
    closeUsageDb();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  describe('pruneRetroSurfacings', () => {
    const now = new Date('2026-11-11T00:00:00.000Z');

    function remaining(): string[] {
      return (getUsageDb().prepare('SELECT retro_id FROM retro_surfacings ORDER BY id').all() as { retro_id: string }[])
        .map((r) => r.retro_id);
    }

    it('deletes rows older than the retention window and keeps newer ones', () => {
      insertSurfacing({ retroId: 'old', surfacedAt: '2026-08-01T00:00:00.000Z' });
      insertSurfacing({ retroId: 'edge-old', surfacedAt: '2026-08-12T23:59:59.000Z' });
      insertSurfacing({ retroId: 'recent', surfacedAt: '2026-10-01T00:00:00.000Z' });

      expect(pruneRetroSurfacings(90, now)).toBe(2);
      expect(remaining()).toEqual(['recent']);
    });

    it('deletes nothing when retention is 0 or negative', () => {
      insertSurfacing({ retroId: 'ancient', surfacedAt: '2020-01-01T00:00:00.000Z' });
      expect(pruneRetroSurfacings(0, now)).toBe(0);
      expect(pruneRetroSurfacings(-5, now)).toBe(0);
      expect(remaining()).toEqual(['ancient']);
    });

    it('does not create usage.db when it does not exist', () => {
      closeUsageDb();
      expect(pruneRetroSurfacings(90, now)).toBe(0);
      expect(existsSync(join(tmpHome, 'usage.db'))).toBe(false);
    });
  });
});

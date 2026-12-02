/**
 * Local usage-telemetry DB (~/.think/usage.db).
 *
 * Holds the append-only log of *retro surfacings* that think 3.x wrote: one
 * row each time the daemon `recall` handler returned a retro. think 4.0
 * retired retros (D-32), so recall writes no new rows (AGT-2862) and the
 * `think retro-usage` report is gone; the rows already on disk stay until
 * the prune loop ages them out.
 *
 * Each row answers: which retro (retro_id), from which repo/cortex (cortex),
 * how it was pulled in (source), and where in the session (session_id +
 * session_seq).
 *
 * Design notes:
 *   - Separate from the per-cortex index DBs on purpose. The sync adapters
 *     only ever touch the index DBs + JSONL; usage.db is never synced, so the
 *     "memories are immutable via sync" invariant is unaffected.
 *   - Aged out. Each row keeps the recall query text, so rows older than
 *     `cortex.usageRetentionDays` (default 90) are deleted by the daemon's
 *     scheduled prune loop (see pruneRetroSurfacings).
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getUsageDbPath } from '../lib/paths.js';

let db: DatabaseSync | null = null;

function ensureUsageSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS retro_surfacings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      retro_id TEXT NOT NULL,
      cortex TEXT NOT NULL,
      query TEXT NOT NULL,
      surfaced_at TEXT NOT NULL,
      score REAL,
      source TEXT NOT NULL DEFAULT 'recall',
      session_id TEXT,
      session_seq INTEGER
    ) STRICT;
  `);
  // Older DBs (pre session columns): add them if missing.
  const cols = new Set(
    (database.prepare('PRAGMA table_info(retro_surfacings)').all() as { name: string }[]).map((c) => c.name),
  );
  if (!cols.has('session_id')) database.exec('ALTER TABLE retro_surfacings ADD COLUMN session_id TEXT;');
  if (!cols.has('session_seq')) database.exec('ALTER TABLE retro_surfacings ADD COLUMN session_seq INTEGER;');

  database.exec('CREATE INDEX IF NOT EXISTS idx_surfacings_retro_id ON retro_surfacings(retro_id);');
  database.exec('CREATE INDEX IF NOT EXISTS idx_surfacings_surfaced_at ON retro_surfacings(surfaced_at);');
  database.exec('CREATE INDEX IF NOT EXISTS idx_surfacings_session ON retro_surfacings(session_id);');
}

/** Returns the singleton usage DB connection, creating the file + schema on first use. */
export function getUsageDb(): DatabaseSync {
  if (db) return db;

  const dbPath = getUsageDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  ensureUsageSchema(db);

  return db;
}

export function closeUsageDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/** Default retention window (days) for retro_surfacings rows. */
export const DEFAULT_USAGE_RETENTION_DAYS = 90;

/**
 * Delete retro_surfacings rows whose surfaced_at is older than `retentionDays`
 * days before `now`. Each row stores the recall query text, so keeping rows
 * forever would retain every prompt that ever surfaced a retro. A value <= 0
 * (or non-finite) disables the age-out and deletes nothing. Does not create
 * usage.db when it does not exist yet. Returns the number of rows deleted.
 */
export function pruneRetroSurfacings(retentionDays: number, now: Date = new Date()): number {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  if (!db && !fs.existsSync(getUsageDbPath())) return 0;
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const res = getUsageDb().prepare('DELETE FROM retro_surfacings WHERE surfaced_at < ?').run(cutoff);
  return Number(res.changes);
}

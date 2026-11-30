/**
 * Count what compaction has left undone in one cortex (think-cli#120).
 *
 * Read-only, and usable without the daemon: `think doctor` and the daemon's
 * `status` RPC both report from here, so they cannot disagree about what
 * "skipped" or "uncompacted" means.
 */

import { DatabaseSync } from 'node:sqlite';
import { scanUncompacted, isOwnEntry, type OwnIdentity } from './compaction-scan.js';
import { getIndexDbPath } from './paths.js';

export interface CompactionBacklog {
  cortex: string;
  /** Entries compaction gave up on (`compaction_status = 'permanently_skipped'`). */
  permanentlySkipped: number;
  /** The same, by recorded reason. `unrecorded` = skipped before reasons were stored. */
  skippedByReason: { 'retries-exhausted': number; 'content-fault': number; unrecorded: number };
  /** Rows marked `running`. At most one can be live; the rest were left by a stopped daemon. */
  running: number;
  /** Rows waiting for an unreachable provider. */
  deferred: number;
  /** Rows marked `queued`. */
  queued: number;
  /** Raw entries with no compaction that this machine has not finished with. */
  uncompacted: number;
  /** The part of `uncompacted` written by this machine's author or peer. */
  uncompactedOwn: number;
}

/**
 * @param db  An open index connection to count from. When absent, the
 *            cortex's index is opened READ-ONLY for the duration of the call,
 *            so a caller outside the daemon (`think doctor`) neither migrates
 *            nor writes the index.
 */
export function readCompactionBacklog(
  cortex: string,
  own: OwnIdentity,
  db?: DatabaseSync,
): CompactionBacklog {
  if (db !== undefined) return countBacklog(cortex, own, db);
  const readOnly = new DatabaseSync(getIndexDbPath(cortex), { readOnly: true });
  try {
    return countBacklog(cortex, own, readOnly);
  } finally {
    readOnly.close();
  }
}

function countBacklog(cortex: string, own: OwnIdentity, db: DatabaseSync): CompactionBacklog {
  const backlog: CompactionBacklog = {
    cortex,
    permanentlySkipped: 0,
    skippedByReason: { 'retries-exhausted': 0, 'content-fault': 0, unrecorded: 0 },
    running: 0,
    deferred: 0,
    queued: 0,
    uncompacted: 0,
    uncompactedOwn: 0,
  };

  // An index last opened by an older think may lack these columns (the
  // read-only path runs no migrations). No status column means compaction
  // has never tracked anything here.
  const cols = new Set(
    (db.prepare("PRAGMA table_info('memories')").all() as { name: string }[]).map((c) => c.name),
  );
  if (!cols.has('compaction_status')) return backlog;
  const reasonExpr = cols.has('compaction_skip_reason') ? 'compaction_skip_reason' : 'NULL';

  const rows = db.prepare(
    `SELECT compaction_status AS status, ${reasonExpr} AS reason, COUNT(*) AS n
       FROM memories
      WHERE compaction_status IN ('permanently_skipped', 'running', 'deferred', 'queued')
        AND deleted_at IS NULL
      GROUP BY 1, 2`,
  ).all() as { status: string; reason: string | null; n: number }[];

  for (const row of rows) {
    if (row.status === 'running') backlog.running += row.n;
    else if (row.status === 'deferred') backlog.deferred += row.n;
    else if (row.status === 'queued') backlog.queued += row.n;
    else {
      backlog.permanentlySkipped += row.n;
      if (row.reason === 'retries-exhausted' || row.reason === 'content-fault') {
        backlog.skippedByReason[row.reason] += row.n;
      } else {
        backlog.skippedByReason.unrecorded += row.n;
      }
    }
  }

  const scan = scanUncompacted(cortex, { db });
  backlog.uncompacted = scan.totalMatching;
  backlog.uncompactedOwn = scan.entries.filter((entry) => isOwnEntry(entry, own)).length;
  return backlog;
}

/**
 * Find raw `kind=memory` entries that still need compaction (think-cli#120,
 * #121). One scanner for every caller that asks "what is left to compact":
 * the daemon's startup backfill, the designated-compactor pass,
 * `think compaction backfill` and the `think doctor` backlog check.
 *
 * The scan reads the cortex's L1 JSONL pages, because only L1 says whether a
 * line is itself a compaction (`compacted_from`) — the L2 index does not keep
 * that field for entries pulled from other peers. L2 supplies the per-entry
 * state this machine holds: its `compaction_links` rows and
 * `compaction_status`.
 *
 * An entry is "uncompacted" when ALL of these hold:
 *   - it is a `kind=memory` line with no `compacted_from` (a raw entry);
 *   - it is not deleted and not forgotten;
 *   - no compaction of it exists: no local `compaction_links` row, and no L1
 *     compaction line (from any peer) naming it in `compacted_from`;
 *   - this machine has not already finished with it: its local
 *     `compaction_status` is not `completed` (compacted, or looked at and
 *     found to need no compaction) and not `permanently_skipped`.
 *
 * Read-only: the scan never writes to L1 or L2.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getConfig } from './config.js';
import { getCortexDb } from '../db/engrams.js';
import { isForgotten } from './memory-tombstones.js';
import { listBranchFiles, readCortexFile } from './git.js';
import { getRepoPath, sanitizeName } from './paths.js';

/** A raw entry that still needs compaction. */
export interface UncompactedEntry {
  id: string;
  ts: string;
  author: string;
  originPeerId: string | null;
  /** Local `compaction_status`, or null when unset or the row is not in L2. */
  status: string | null;
  /** False when L1 has the line but this machine's L2 index does not yet. */
  indexed: boolean;
}

/** Whose entries count as this machine's own. */
export interface OwnIdentity {
  author: string | null;
  peerId: string | null;
}

export interface ScanOptions {
  /** Inclusive lower bound on the entry's `ts` (ISO-8601). */
  since?: string;
  /** Exclusive upper bound on the entry's `ts` (ISO-8601). */
  until?: string;
  /** Keep only entries by this author. */
  author?: string;
  /** Keep only this machine's own entries (see `isOwnEntry`). */
  ownOnly?: OwnIdentity;
  /** Stop after this many matches. Unlimited when absent. */
  limit?: number;
  /**
   * Which end of the timeline `limit` keeps. `newest` (default) favours
   * recent entries, as the startup backfill always has; `oldest` works a
   * backlog off chronologically. Returned entries are always oldest-first.
   */
  keep?: 'newest' | 'oldest';
  /** Test seam: the L2 handle. Defaults to the cortex's index DB. */
  db?: DatabaseSync;
  /** Test seam: the directory holding the cortex's L1 pages. */
  cortexDir?: string;
}

export interface ScanResult {
  /** Matching entries, oldest first, after `limit`. */
  entries: UncompactedEntry[];
  /** How many entries matched before `limit` was applied. */
  totalMatching: number;
}

/** True when `entry` was written by this machine's author or peer id. */
export function isOwnEntry(
  entry: { author: string; originPeerId: string | null },
  own: OwnIdentity,
): boolean {
  if (own.author !== null && own.author.length > 0 && entry.author === own.author) return true;
  return own.peerId !== null && own.peerId.length > 0 && entry.originPeerId === own.peerId;
}

const PAGE_NAME = /^\d{6}\.jsonl$/;

export interface PageSource {
  /** Page basenames, oldest first. */
  pages: string[];
  /** A page's text, or null when it cannot be read. */
  read: (page: string) => string | null;
}

/**
 * Where a cortex's L1 pages are read from.
 *
 * The cortex branch as last fetched (`origin/<cortex>`), through git, is the
 * source. The repo's working tree is NOT: the daemon writes pages with git
 * plumbing and never checks the branch out, so the working tree holds
 * whichever cortex was checked out last and, on a machine with several
 * cortexes, has no directory for the others. Reading it made the startup
 * backfill, `think compaction backfill` and the doctor count find nothing
 * for every cortex but that one.
 *
 * The working-tree directory is still used when the branch has no pages (a
 * cortex with no fetched remote branch) and when a test passes `cortexDir`.
 */
export function pageSource(safeCortex: string, cortexDir?: string): PageSource {
  const fromDir = (dir: string): PageSource => {
    let pages: string[] = [];
    try {
      pages = fs.readdirSync(dir).filter((f) => PAGE_NAME.test(f)).sort();
    } catch {
      // No such directory: nothing to scan.
    }
    return {
      pages,
      read: (page) => {
        try {
          return fs.readFileSync(path.join(dir, page), 'utf-8');
        } catch {
          return null;
        }
      },
    };
  };
  if (cortexDir !== undefined) return fromDir(cortexDir);

  let branchPages: string[] = [];
  try {
    branchPages = listBranchFiles(safeCortex, '.jsonl').filter((f) => PAGE_NAME.test(f));
  } catch {
    // No repo, or an unsafe name: fall through to the working tree.
  }
  if (branchPages.length > 0) {
    return { pages: branchPages, read: (page) => readCortexFile(safeCortex, page) };
  }
  return fromDir(path.join(getRepoPath(), safeCortex));
}

/**
 * Scan one cortex for uncompacted raw entries. Returns an empty result when
 * the cortex name is invalid or it has no L1 directory; never throws for a
 * missing or unreadable page (that page is skipped).
 */
export function scanUncompacted(cortex: string, options: ScanOptions = {}): ScanResult {
  const empty: ScanResult = { entries: [], totalMatching: 0 };

  let safeCortex: string;
  try {
    safeCortex = sanitizeName(cortex);
  } catch {
    return empty;
  }

  const source = pageSource(safeCortex, options.cortexDir);
  const pages = source.pages;
  if (pages.length === 0) return empty;

  let db: DatabaseSync | null = null;
  try {
    db = options.db ?? getCortexDb(safeCortex);
  } catch {
    db = null;
  }
  const local = db === null ? null : localState(db);

  const keepNewest = (options.keep ?? 'newest') === 'newest';
  const limit = options.limit !== undefined && options.limit > 0 ? options.limit : Infinity;

  // Raw ids some L1 compaction line already covers. A compaction is appended
  // after the raw entry it folds, so a newest-first walk meets the compaction
  // line before the raw line and this set is complete by the time it matters.
  const compactedInL1 = new Set<string>();
  const matches: UncompactedEntry[] = [];
  let totalMatching = 0;

  for (let p = pages.length - 1; p >= 0; p--) {
    const raw = source.read(pages[p]);
    if (raw === null) continue;
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (line.length === 0) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const id = typeof parsed.id === 'string' ? parsed.id : null;
      if (id === null) continue;
      const kind = typeof parsed.kind === 'string' ? parsed.kind : 'memory';
      if (kind !== 'memory') continue;

      if (Array.isArray(parsed.compacted_from) && parsed.compacted_from.length > 0) {
        for (const rawId of parsed.compacted_from) {
          if (typeof rawId === 'string') compactedInL1.add(rawId);
        }
        continue;
      }

      if (parsed.deleted_at !== null && parsed.deleted_at !== undefined) continue;
      if (compactedInL1.has(id)) continue;

      const ts = typeof parsed.ts === 'string' ? parsed.ts : '';
      if (options.since !== undefined && ts < options.since) continue;
      if (options.until !== undefined && ts >= options.until) continue;

      const author = typeof parsed.author === 'string' ? parsed.author : 'unknown';
      if (options.author !== undefined && author !== options.author) continue;
      const originPeerId = typeof parsed.origin_peer_id === 'string' ? parsed.origin_peer_id : null;
      if (options.ownOnly !== undefined && !isOwnEntry({ author, originPeerId }, options.ownOnly)) continue;

      let status: string | null = null;
      let indexed = false;
      if (local !== null) {
        if (local.isLinked(id)) continue;
        const row = local.row(id);
        indexed = row !== undefined;
        status = row?.compaction_status ?? null;
        if (row?.deleted_at) continue;
        if (status === 'completed' || status === 'permanently_skipped') continue;
        if (local.isForgotten(id)) continue;
      }

      totalMatching += 1;
      if (keepNewest && matches.length >= limit) continue;
      matches.push({ id, ts, author, originPeerId, status, indexed });
    }
  }

  // `matches` is newest-first. Keeping the oldest means taking its tail.
  const kept = keepNewest || matches.length <= limit ? matches : matches.slice(matches.length - limit);
  kept.reverse();
  return { entries: kept, totalMatching };
}

function localState(db: DatabaseSync): {
  isLinked: (id: string) => boolean;
  row: (id: string) => { compaction_status: string | null; deleted_at: string | null } | undefined;
  isForgotten: (id: string) => boolean;
} | null {
  try {
    const linked = db.prepare('SELECT 1 FROM compaction_links WHERE raw_id = ? LIMIT 1');
    const row = db.prepare('SELECT compaction_status, deleted_at FROM memories WHERE id = ?');
    // `memory_tombstones` is absent on an index an older think last migrated
    // (a read-only caller runs no migrations); nothing is forgotten there.
    const hasTombstones =
      (db.prepare("PRAGMA table_info('memory_tombstones')").all() as unknown[]).length > 0;
    const forgotten = (id: string): boolean => hasTombstones && isForgotten(db, id);
    return {
      isLinked: (id) => linked.get(id) !== undefined,
      row: (id) => row.get(id) as { compaction_status: string | null; deleted_at: string | null } | undefined,
      isForgotten: forgotten,
    };
  } catch {
    return null;
  }
}

/** This machine's author and peer id, as configured. */
export function ownIdentityFromConfig(): OwnIdentity {
  const config = getConfig();
  return {
    author: config.cortex?.author ?? null,
    peerId: typeof config.peerId === 'string' && config.peerId.length > 0 ? config.peerId : null,
  };
}

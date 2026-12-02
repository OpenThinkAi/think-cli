/**
 * Read a cortex's L1 JSONL pages. Shared by every reader that walks the
 * pages directly: bulk delete (`daemon/delete-bulk-handler.ts`) and the
 * compaction scan. Read-only: nothing here writes to L1.
 */

import fs from 'node:fs';
import path from 'node:path';
import { listBranchFiles, readCortexFile } from './git.js';
import { getRepoPath } from './paths.js';

/** An L1 page's basename: six digits and `.jsonl`. */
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

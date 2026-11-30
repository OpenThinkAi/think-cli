/**
 * Check: compaction backlog per cortex (think-cli#120).
 *
 * Compaction fails quietly. An entry it gives up on stays raw and never takes
 * part in supersession, so recall keeps returning it, possibly outdated, and
 * nothing says so. This check counts, for every cortex on this machine:
 *
 *   - `permanently_skipped` entries, by recorded reason;
 *   - rows stuck `running` (only one compaction runs at a time, so more than
 *     one means a stopped daemon left them behind — the next daemon start
 *     clears them). Blind spot: one row is assumed to be the live job, so a
 *     single row left behind by a stopped daemon is not reported;
 *   - rows `deferred` because the provider was unreachable;
 *   - raw entries not yet compacted, and how many of those are this
 *     machine's own.
 *
 * It warns when a count passes its threshold. Never fixable: re-queuing
 * skipped entries makes LLM calls and writes to a shared cortex, which is
 * `think compaction retry`'s explicit job, not something `--fix` should do.
 */

import { listKnownCortexes } from '../../db/engrams.js';
import { getConfig } from '../config.js';
import { readCompactionBacklog, type CompactionBacklog } from '../compaction-backlog.js';
import { ownIdentityFromConfig, type OwnIdentity } from '../compaction-scan.js';
import { result, plural, type CheckResult } from './types.js';

export const COMPACTION_BACKLOG_CHECK_ID = 'compaction-backlog';

/** Warn at this many `permanently_skipped` entries in one cortex. */
export const SKIPPED_WARN_THRESHOLD = 25;
/** Warn at this many `deferred` entries in one cortex. */
export const DEFERRED_WARN_THRESHOLD = 25;
/** Warn at this many of this machine's own entries still uncompacted. */
export const UNCOMPACTED_OWN_WARN_THRESHOLD = 500;

export interface CompactionBacklogOptions {
  /** Cortexes to check. Defaults to every cortex under the index dir. */
  cortexes?: string[];
  /** Seam for the counts. Tests MUST inject — never the real index. */
  read?: (cortex: string, own: OwnIdentity) => CompactionBacklog;
  /** Whose entries are this machine's own. Defaults to config. */
  own?: OwnIdentity;
  /** Whether compaction is enabled here. Defaults to config. */
  compactionEnabled?: boolean;
}

export function checkCompactionBacklog(options: CompactionBacklogOptions = {}): CheckResult {
  const read = options.read ?? readCompactionBacklog;
  const config = options.own === undefined || options.compactionEnabled === undefined ? getConfig() : undefined;
  const own: OwnIdentity = options.own ?? ownIdentityFromConfig();
  const enabled = options.compactionEnabled ?? config?.compaction?.enabled !== false;

  let cortexes: string[];
  try {
    cortexes = options.cortexes ?? listKnownCortexes();
  } catch (err) {
    return result(COMPACTION_BACKLOG_CHECK_ID, 'warn', `Could not list cortexes: ${message(err)}.`);
  }
  if (cortexes.length === 0) {
    return result(COMPACTION_BACKLOG_CHECK_ID, 'pass', 'No cortex index on this machine.');
  }

  const lines: string[] = [];
  const advice = new Set<string>();
  let warn = false;
  let clear = 0;

  for (const cortex of cortexes) {
    let backlog: CompactionBacklog;
    try {
      backlog = read(cortex, own);
    } catch (err) {
      // "Could not look" is not "nothing to report".
      warn = true;
      lines.push(`${cortex}: could not read (${message(err)})`);
      continue;
    }

    const reasons = backlog.skippedByReason;
    const reasonNote = backlog.permanentlySkipped > 0
      ? ` (${reasons['retries-exhausted']} retries-exhausted, ${reasons['content-fault']} content-fault, ${reasons.unrecorded} unrecorded)`
      : '';
    const staleRunning = Math.max(0, backlog.running - 1);
    // A machine can hold dozens of cortexes; name only the ones with something to report.
    if (backlog.permanentlySkipped + staleRunning + backlog.deferred + backlog.uncompacted === 0) {
      clear += 1;
      continue;
    }
    lines.push(
      `${cortex}: ${backlog.permanentlySkipped} permanently skipped${reasonNote}, ` +
      `${staleRunning} stuck running, ${backlog.deferred} deferred, ` +
      `${backlog.uncompacted} uncompacted (${backlog.uncompactedOwn} yours)`,
    );

    if (backlog.permanentlySkipped >= SKIPPED_WARN_THRESHOLD) {
      warn = true;
      advice.add('`think compaction retry --dry-run` counts the skipped entries; without `--dry-run` it re-queues them');
    }
    if (staleRunning > 0) {
      warn = true;
      advice.add('restart the daemon (`think daemon stop && think daemon start`) to clear rows stuck running');
    }
    if (backlog.deferred >= DEFERRED_WARN_THRESHOLD) {
      warn = true;
      advice.add('deferred entries are waiting for the LLM provider; they resume when it answers');
    }
    if (enabled && backlog.uncompactedOwn >= UNCOMPACTED_OWN_WARN_THRESHOLD) {
      warn = true;
      advice.add('a large part of your own entries has never been compacted; see the llm-providers check in this report');
    }
  }

  const clearNote = clear > 0 ? `${plural(clear, 'cortex', 'cortexes')} with nothing skipped, stuck, deferred or uncompacted` : '';
  const summary = `Compaction backlog across ${plural(cortexes.length, 'cortex', 'cortexes')}: ${[...lines, clearNote].filter((l) => l.length > 0).join('; ')}.`;
  if (!warn) return result(COMPACTION_BACKLOG_CHECK_ID, 'pass', summary);
  const advised = advice.size > 0 ? ` ${[...advice].join('; ')}.` : '';
  return result(COMPACTION_BACKLOG_CHECK_ID, 'warn', `${summary}${advised}`, false);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

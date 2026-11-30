/**
 * Designated compactor (think-cli#121).
 *
 * With `compaction.designated: true` this peer compacts for the whole
 * cortex: every `compaction.designatedIntervalMinutes` it scans for raw
 * entries by ANY author that still need compaction and enqueues up to
 * `compaction.startupBackfillCap` of them. Teams that want one machine and
 * one model to do a cortex's compaction set this on that machine and
 * `compaction.enabled: false` on the others, which then need no LLM key.
 *
 * Deliberately small. There is no election and no lock: the setting is a
 * per-machine choice a team agrees on, and two machines that both set it
 * will both compact. What keeps the result sane is the scan itself, which
 * skips an entry once an L1 compaction line from any peer covers it.
 *
 * Each pass is bounded twice: by the cap, and by skipping the pass entirely
 * while the queue still holds work from the previous one, so a slow or
 * unreachable provider cannot make the queue grow without limit.
 */

import { getConfig } from '../../lib/config.js';
import { resolveBackfillConfig } from '../../lib/compaction-config.js';
import { ownIdentityFromConfig } from '../../lib/compaction-scan.js';
import { daemonLog } from '../log.js';
import {
  scanAndEnqueueUncompacted,
  type CompactionQueue,
} from './queue.js';

export interface DesignatedCompactorHandle {
  stop(): void;
}

/**
 * Run one designated-compactor pass if this peer is designated and the queue
 * is idle for the cortex. Returns the number of entries enqueued. Exported
 * for tests; the timer below is its only production caller.
 */
export function runDesignatedPass(queue: CompactionQueue, cortex: string): number {
  const config = getConfig();
  const resolved = resolveBackfillConfig(config.compaction);
  if (!resolved.designated || config.compaction?.enabled === false) return 0;
  if (queue.getDepth(cortex) > 0) return 0;
  return scanAndEnqueueUncompacted(queue, [cortex], {
    mode: 'all',
    cap: resolved.cap,
    own: ownIdentityFromConfig(),
    label: 'designated',
  });
}

/**
 * Start the periodic pass for `cortex`. Returns `null` when this peer is not
 * a designated compactor, so the caller starts no timer at all.
 *
 * The interval is fixed when the daemon starts; the designated flag and the
 * cap are re-read on every pass, so turning the setting off takes effect on
 * the next tick without a restart.
 */
export function startDesignatedCompactor(
  queue: CompactionQueue,
  cortex: string,
): DesignatedCompactorHandle | null {
  const resolved = resolveBackfillConfig(getConfig().compaction);
  if (!resolved.designated) return null;

  daemonLog(
    'compaction-queue',
    `designated compactor: this peer compacts every author's entries in cortex '${cortex}', ` +
    `up to ${resolved.cap} every ${resolved.designatedIntervalMinutes} min`,
  );

  const timer = setInterval(() => {
    try {
      runDesignatedPass(queue, cortex);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      daemonLog('compaction-queue', `designated compactor pass failed: ${msg}`);
    }
  }, resolved.designatedIntervalMinutes * 60_000);
  // The pass must never be what keeps the daemon process alive.
  timer.unref();

  return { stop: () => clearInterval(timer) };
}

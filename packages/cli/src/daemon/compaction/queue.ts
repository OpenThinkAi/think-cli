/**
 * Compaction queue + worker loop — AGT-299, AGT-302
 *
 * In-memory FIFO queue that drains compaction jobs asynchronously after the
 * sync endpoint writes a new `kind=memory` entry to L1+L2. One or more worker
 * coroutines drain the queue, calling the compaction pipeline (AGT-298) with
 * exponential backoff on failure.
 *
 * Queue state is NOT persisted across daemon restarts. On daemon startup,
 * `resetInterruptedCompactions` clears the statuses a stopped daemon left
 * behind, and `scanAndEnqueueUncompacted` scans L1 for raw `kind=memory`
 * entries that still need compaction and re-enqueues them (cap: 100 per
 * cortex by default; `compaction.startupBackfill` picks whose entries),
 * excluding entries this machine has finished with (`completed`) or given up
 * on (`permanently_skipped`, AGT-302).
 *
 * AGT-301 wired the live apply path. AGT-302 added per-entry `compaction_status`
 * tracking and routes both retries-exhausted and content-fault failures to
 * `permanently_skipped` so they don't re-enter the queue on every daemon restart.
 *
 * think-cli#120 changed what counts as a failure of the ENTRY. A provider
 * that cannot be reached is not one: the job is put back at the head of the
 * queue with `compaction_status = 'deferred'`, the worker waits with a growing
 * backoff, and no retry budget is spent. See `failure.ts` for the taxonomy.
 * `permanently_skipped` rows now record why (`compaction_skip_reason`) and can
 * be re-queued with `think compaction retry`.
 *
 * `compaction_status` values: NULL (pending, not in the queue), `queued`,
 * `running`, `deferred`, `completed`, `permanently_skipped`.
 */

import { getCortexDb } from '../../db/engrams.js';
import { sanitizeName } from '../../lib/paths.js';
import { getConfig } from '../../lib/config.js';
import { scanUncompacted, isOwnEntry, ownIdentityFromConfig, type OwnIdentity } from '../../lib/compaction-scan.js';
import {
  resolveBackfillConfig,
  resolveSupersedesMode,
  type StartupBackfillMode,
  type SupersedesMode,
} from '../../lib/compaction-config.js';
import { appliedTeamSettings } from '../../lib/team-settings.js';
import { sanitizeForLog } from '../../lib/sanitize.js';
import { searchVectors } from '../../lib/search-vectors.js';
import { gateSupersedes } from '../../lib/supersession-guard.js';
import { parseTopicsJson } from '../../lib/topics.js';
import { daemonLog } from '../log.js';
import type { NewEntry, CandidateEntry } from './call.js';
import {
  PermanentCompactionFailure,
  classifyCompactionError,
  type CompactionFailureKind,
} from './failure.js';

export { PermanentCompactionFailure };

/**
 * When true, the worker logs what would be compacted but does NOT call the LLM
 * or write any output. Set to false — AGT-301 wired the live apply path.
 */
const DRY_RUN = false;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Initial backoff delay in milliseconds. Doubles on each retry. */
const BACKOFF_BASE_MS = 1000;
/** Maximum number of retry attempts per job (4 retries → delays: 1s, 4s, 16s, 64s). */
const MAX_RETRIES = 4;
/**
 * Wait before re-trying the head job after a provider outage. Doubles on each
 * consecutive outage up to the cap, and resets as soon as a job gets through,
 * so a provider that is down for hours is asked every 15 minutes, not every
 * few seconds.
 */
const OUTAGE_BACKOFF_BASE_MS = 30_000;
const OUTAGE_BACKOFF_MAX_MS = 15 * 60_000;

/** Why an entry was marked `permanently_skipped` (`compaction_skip_reason`). */
export type CompactionSkipReason = 'retries-exhausted' | 'content-fault';

type CompactionStatus = 'queued' | 'running' | 'deferred' | 'completed' | 'permanently_skipped';

/** What `processJobWithRetry` did with a job. */
type JobDisposition = 'finished' | 'deferred';
/** Top-K candidates to retrieve for the triage gate similarity check. */
const TRIAGE_TOP_K = 10;
/** Default cosine similarity threshold below which LLM call is skipped. */
const TRIAGE_THRESHOLD_DEFAULT = 0.6;
/**
 * Default pairwise cosine floor for accepting an LLM-proposed supersession
 * (issue #87). Deliberately below the triage threshold: it only backstops the
 * structural evidence gate against low-similarity stragglers inside the
 * top-K, not re-litigates triage. Config: `compaction.supersedeMinCosine`.
 */
const SUPERSEDE_MIN_COSINE_DEFAULT = 0.4;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** @internal Exported for test-only use via `_setPipelineForTest`. */
export interface CompactionJob {
  entry_id: string;
  cortex: string;
}

// ---------------------------------------------------------------------------
// CompactionQueue
// ---------------------------------------------------------------------------

export class CompactionQueue {
  /** FIFO queue of pending compaction jobs. */
  private readonly queue: CompactionJob[] = [];

  /**
   * Per-cortex depth counter tracking queued + in-flight jobs. Decremented
   * in the worker `finally` block after each job finishes (whether success,
   * permanent failure, or skip). O(1) reads for the status endpoint.
   *
   * Semantic: depth=0 means no jobs are queued OR currently being processed
   * for that cortex. It does NOT mean all compaction writes have been applied
   * (that is AGT-301's responsibility).
   */
  private readonly depthByCortex = new Map<string, number>();

  /** Whether the worker loop(s) have been started. */
  private started = false;

  /**
   * Stored resolve callback for the event-driven worker wakeup signal.
   * `enqueue()` resolves it to wake the sleeping worker instead of busy-polling.
   * One slot is sufficient for a single-worker queue; see `start()` note on
   * multi-worker wakeup if parallelism is added in the future.
   */
  private wakeWorker?: () => void;

  /**
   * Number of compaction jobs that were skipped by the triage gate because
   * max cosine similarity was below the threshold. Resets on process restart.
   * Exposed via `getStats()` for the daemon log and status endpoint.
   */
  private _compactionsSkippedTriage = 0;

  /**
   * Number of compaction jobs that passed the triage gate (i.e., similarity
   * was above threshold). In DRY_RUN mode (until AGT-301 ships) no actual LLM
   * call is made, but the gate was passed — hence "passed_triage" rather than
   * "ran". Resets on process restart.
   */
  private _compactionsPassedTriage = 0;

  /**
   * Optional pipeline override for testing. When set, `runCompactionPipeline`
   * delegates to this function instead of the real implementation. Allows tests
   * to exercise the retry-with-backoff control flow without subclassing or
   * touching production modules.
   *
   * @internal Not part of the public API. Set via `_setPipelineForTest` only.
   */
  private _pipelineOverride?: (job: CompactionJob) => Promise<void>;

  /**
   * Entries that are queued, deferred or being processed, keyed by
   * `jobKey`. Makes `enqueue` idempotent, so the startup scan, the
   * interrupted-row re-queue and `think compaction retry` cannot put the same
   * entry in the queue twice (which would compact it twice).
   */
  private readonly pending = new Set<string>();

  /** Consecutive provider outages seen by the worker; drives the backoff. */
  private consecutiveOutages = 0;

  /** Sleep used for backoff waits. Replaced in tests. */
  private sleepFn: (ms: number) => Promise<void> = sleep;

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Push a new compaction job onto the FIFO queue, set the entry's
   * `compaction_status` to `'queued'` in L2, and wake any sleeping worker.
   * Idempotent: an entry that is already queued, deferred or being processed
   * is left alone and `false` is returned.
   */
  enqueue(entry_id: string, cortex: string): boolean {
    const key = jobKey(entry_id, cortex);
    if (this.pending.has(key)) return false;
    this.pending.add(key);
    setCompactionStatus(entry_id, cortex, 'queued');
    this.queue.push({ entry_id, cortex });
    this.depthByCortex.set(cortex, (this.depthByCortex.get(cortex) ?? 0) + 1);

    // Wake the idle worker (if any) immediately rather than waiting for the next
    // poll cycle. With a single stored resolve, multiple rapid enqueues coalesce
    // into one wakeup — the worker drains the entire queue in one pass.
    if (this.wakeWorker !== undefined) {
      this.wakeWorker();
      this.wakeWorker = undefined;
    }
    return true;
  }

  /** @internal Test seam. True while the entry is queued, deferred or being processed. */
  isPending(entry_id: string, cortex: string): boolean {
    return this.pending.has(jobKey(entry_id, cortex));
  }

  /**
   * Spawn a single worker coroutine that serially drains the queue.
   *
   * Parallelism (workerCount > 1) is intentionally not exposed: the current
   * wakeup mechanism uses a single stored `resolve` callback that would
   * silently stall additional workers. A multi-worker design (broadcast set
   * or EventEmitter) can be added when the use case demands it. AGT-301
   * should not add a `workerCount` parameter without first fixing wakeup.
   *
   * Calling `start()` more than once is a no-op — idempotent.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.runWorker();
  }

  /**
   * Returns the current number of pending jobs for the given cortex.
   * Used by the status endpoint (AGT-287) to surface queue depth per cortex.
   */
  getDepth(cortex: string): number {
    return this.depthByCortex.get(cortex) ?? 0;
  }

  /**
   * Returns process-lifetime metrics counters for the compaction triage gate.
   * Values reset on daemon restart.
   *
   * - `compactions_skipped_triage`: jobs where max cosine < threshold → LLM skipped.
   * - `compactions_passed_triage`: jobs where max cosine ≥ threshold → gate passed.
   *   In DRY_RUN mode (until AGT-301 ships), no actual LLM call is made even when
   *   the gate passes; the counter reflects "passed the gate", not "called the LLM".
   */
  getStats(): { compactions_skipped_triage: number; compactions_passed_triage: number } {
    return {
      compactions_skipped_triage: this._compactionsSkippedTriage,
      compactions_passed_triage: this._compactionsPassedTriage,
    };
  }

  /**
   * @internal Test-only. Inject a custom pipeline function that replaces the
   * real `runCompactionPipeline` implementation. Used to exercise the
   * `processJobWithRetry` backoff loop without touching production modules.
   *
   * Call with `undefined` to restore the real implementation.
   */
  _setPipelineForTest(fn: ((job: CompactionJob) => Promise<void>) | undefined): void {
    this._pipelineOverride = fn;
  }

  /**
   * @internal Test-only. Replace the backoff sleep (retry and outage waits) so
   * tests do not wait real seconds. Call with `undefined` to restore.
   */
  _setSleepForTest(fn: ((ms: number) => Promise<void>) | undefined): void {
    this.sleepFn = fn ?? sleep;
  }

  // ---------------------------------------------------------------------------
  // Worker loop
  // ---------------------------------------------------------------------------

  /**
   * Single worker coroutine. Loops until the process exits:
   *   1. Pull the next job from the queue.
   *   2. If empty: wait for an event-driven wakeup from `enqueue()`.
   *   3. Set compaction_status to 'running' before processing.
   *   4. Process the job with retry-with-backoff.
   *   5. Decrement the per-cortex depth counter (queued + in-flight).
   */
  private async runWorker(): Promise<void> {
    while (true) {
      const job = this.queue.shift();

      if (job === undefined) {
        // Queue is empty — wait for enqueue() to signal a new job.
        // This is event-driven: no busy-poll, no CPU overhead during idle periods.
        await new Promise<void>(resolve => {
          this.wakeWorker = resolve;
        });
        continue;
      }

      // Mark the entry as actively being processed.
      setCompactionStatus(job.entry_id, job.cortex, 'running');

      let disposition: JobDisposition = 'finished';
      try {
        disposition = await this.processJobWithRetry(job);
      } finally {
        if (disposition === 'finished') {
          // Decrement depth after job completes (success or permanent failure).
          this.pending.delete(jobKey(job.entry_id, job.cortex));
          const prev = this.depthByCortex.get(job.cortex) ?? 0;
          if (prev <= 1) {
            this.depthByCortex.delete(job.cortex);
          } else {
            this.depthByCortex.set(job.cortex, prev - 1);
          }
        }
      }

      if (disposition === 'deferred') {
        // Provider outage. The job goes back to the head of the queue, still
        // counted in the depth, and the worker waits before asking again.
        // Every other job needs the same provider, so holding the whole queue
        // is the point: nothing behind this job burns its retries either.
        this.queue.unshift(job);
        const delayMs = Math.min(
          OUTAGE_BACKOFF_BASE_MS * Math.pow(2, this.consecutiveOutages),
          OUTAGE_BACKOFF_MAX_MS,
        );
        this.consecutiveOutages += 1;
        log(
          `compaction provider unreachable: ${this.queue.length} job(s) waiting, ` +
          `none marked failed — next attempt in ${Math.round(delayMs / 1000)}s`,
        );
        await this.sleepFn(delayMs);
      } else if (this.consecutiveOutages > 0) {
        log('compaction provider reachable again — resuming the queue');
        this.consecutiveOutages = 0;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Job processing with exponential backoff
  // ---------------------------------------------------------------------------

  /**
   * Attempt to run the compaction pipeline for one job. What happens on an
   * error depends on its kind (see `failure.ts`):
   *
   *   - `outage`: the provider could not be reached. Status becomes
   *     `deferred` and `'deferred'` is returned; the worker re-queues the job
   *     and waits. No retry budget is spent (think-cli#120).
   *   - `config`: consent or provider configuration is missing on this
   *     machine. The status is cleared so the entry stays pending and is
   *     picked up after the setting is fixed.
   *   - `content`: `permanently_skipped`, reason `content-fault`, no retries.
   *   - `transient`: retried up to MAX_RETRIES times with exponential backoff
   *     (1s → 4s → 16s → 64s), then `permanently_skipped`, reason
   *     `retries-exhausted` (AGT-302).
   */
  private async processJobWithRetry(job: CompactionJob): Promise<JobDisposition> {
    // Hoist loop-invariant sanitized values — these don't change between retries.
    const safeId = sanitizeForLog(job.entry_id);
    const safeCortex = sanitizeForLog(job.cortex);

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const outcome = await this.runCompactionPipeline(job);
        if (outcome.result === 'disabled') {
          // Kill-switch drain: nothing was decided about this entry, so it
          // must not look finished. Cleared status = pending again once
          // compaction is re-enabled.
          setCompactionStatus(job.entry_id, job.cortex, null);
          return 'finished';
        }
        // Any other clean return from pipeline — success, triage-skip,
        // no-candidates, or L2 miss — is logically "done with this entry".
        // Mark completed so backfill won't re-enqueue.
        setCompactionStatus(job.entry_id, job.cortex, 'completed');
        log(`compaction completed: entry=${safeId} cortex=${safeCortex}`);
        return 'finished';
      } catch (err: unknown) {
        const kind = classifyCompactionError(err);
        const safeMsg = sanitizeForLog(err instanceof Error ? err.message : String(err));

        if (kind === 'content') {
          // A content-level fault (e.g. response_invalid) won't improve with
          // retries. Map directly to permanently_skipped without consuming
          // retry budget.
          setCompactionStatus(job.entry_id, job.cortex, 'permanently_skipped', 'content-fault');
          log(`[ERROR] compaction permanently skipped for entry ${safeId} (reason=content-fault): ${safeMsg} (cortex=${safeCortex})`);
          return 'finished';
        }

        if (kind === 'config') {
          // Consent or provider configuration is missing — retrying won't
          // help and the entry is not at fault. Clear the status so a config
          // fix + daemon restart re-picks up the entry via backfill.
          setCompactionStatus(job.entry_id, job.cortex, null);
          log(
            `compaction not run, entry stays pending: the provider refused this machine's LLM configuration or request ` +
            `(entry=${safeId}, cortex=${safeCortex}): ${safeMsg}`,
          );
          return 'finished';
        }

        if (kind === 'outage') {
          setCompactionStatus(job.entry_id, job.cortex, 'deferred');
          log(`compaction deferred: provider unreachable (entry=${safeId}, cortex=${safeCortex}): ${safeMsg}`);
          return 'deferred';
        }

        if (attempt === MAX_RETRIES) {
          // Exhausted all retries for a transient error. Mark
          // permanently_skipped so the entry doesn't re-enter on next restart
          // until explicitly re-queued via `think compaction retry`.
          setCompactionStatus(job.entry_id, job.cortex, 'permanently_skipped', 'retries-exhausted');
          log(
            `[ERROR] compaction permanently skipped for entry ${safeId} (reason=retries-exhausted): ${safeMsg} (cortex=${safeCortex}). ` +
            'Once the cause is fixed, `think compaction retry --reason retries-exhausted` puts it back in the queue.',
          );
          return 'finished';
        }

        // Exponential backoff: attempt 0→1s, 1→4s, 2→16s, 3→64s
        const delayMs = BACKOFF_BASE_MS * Math.pow(4, attempt);
        log(`compaction attempt ${attempt + 1} failed (entry=${safeId}, cortex=${safeCortex}): ${safeMsg} — retrying in ${delayMs}ms`);
        await this.sleepFn(delayMs);
      }
    }
    // Unreachable: the last attempt returns above. TypeScript needs the return.
    return 'finished';
  }

  /**
   * Run the compaction pipeline for one job.
   *
   * AGT-300 triage gate (`prepareCompaction`):
   *   1. Read entry content + embedding from L2.
   *   2. If the embedding is present, vector-search L2 for the top-K most
   *      similar entries in the same cortex (excluding the entry itself).
   *   3. If max(candidate.cosine) < triageThreshold, skip the LLM call — the
   *      raw entry IS the current entry (no compacted entry is written).
   *   4. Otherwise call the LLM, guard its proposed supersessions, and apply.
   *
   * Throws on any error so the caller can classify it (`failure.ts`).
   *
   * Delegates to `_pipelineOverride` when set (test-only injection).
   */
  private async runCompactionPipeline(
    job: CompactionJob,
    options: { applySupersedes?: boolean } = {},
  ): Promise<CompactionOutcome> {
    if (this._pipelineOverride !== undefined) {
      await this._pipelineOverride(job);
      return { result: 'done' };
    }

    // Sanitize all externally-sourced values used in log lines once, up-front.
    // entry_id comes from L1 JSONL (external data); cortex comes from config/API.
    // Both must be sanitized before interpolation into log lines (AGT-277 pattern).
    const safeId = sanitizeForLog(job.entry_id);
    const safeCortex = sanitizeForLog(job.cortex);

    // Kill-switch: compaction.enabled = false in config disables LLM calls
    // without revoking general LLM consent. Jobs drain as no-op skips.
    if (getConfig().compaction?.enabled === false) {
      log(`compaction disabled by config (entry=${safeId}, cortex=${safeCortex})`);
      return { result: 'disabled' };
    }

    // Already compacted (a retry or backfill raced a queued job, or the entry
    // was re-queued by hand): compacting it again would write a duplicate.
    if (hasCompactionLink(job.entry_id, job.cortex)) {
      log(`compaction skipped: entry ${safeId} is already compacted (cortex=${safeCortex})`);
      return { result: 'already-compacted' };
    }

    const prepared = prepareCompaction(job.entry_id, job.cortex);

    if (prepared.state === 'not-found') {
      // Entry not found in L2 — skip (may have been deleted or L2 insert
      // failed; backfill on next startup handles the reconciliation case).
      log(`compaction skipped: entry ${safeId} not found in L2 (cortex=${safeCortex})`);
      return { result: 'not-found' };
    }

    if (prepared.state === 'triage-skipped') {
      this._compactionsSkippedTriage++;
      log(
        `compaction triage: skipped LLM (entry=${safeId}, cortex=${safeCortex}, ` +
        `max_cosine=${prepared.maxSimilarity.toFixed(4)}, threshold=${prepared.threshold}) — no_compaction_needed`,
      );
      return { result: 'triage-skipped' };
    }

    this._compactionsPassedTriage++;

    if (prepared.state === 'no-candidates') {
      // No usable candidates — skip LLM call. Raw entry remains as current state.
      log(`compaction skipped: no candidates for entry=${safeId} cortex=${safeCortex}`);
      return { result: 'no-candidates' };
    }

    const { newEntry, candidates, similarityById } = prepared;

    if (DRY_RUN) {
      // Dry-run: log intent without calling the LLM or writing any output.
      log(
        `[dry-run] would compact entry=${safeId} cortex=${safeCortex} ` +
        `content="${newEntry.content.slice(0, 60)}${newEntry.content.length > 60 ? '…' : ''}"`,
      );
      return { result: 'done' };
    }

    const { runCompaction } = await import('./call.js');
    const result = await runCompaction(newEntry, candidates);

    if (result.status === 'response_invalid') {
      // Content-level failure — the LLM responded but produced unparseable
      // output. Throw PermanentCompactionFailure so the caller maps this
      // directly to permanently_skipped without consuming retry budget.
      // Retrying the same prompt with the same entry content won't produce a
      // valid response; this is a content fault, not a transient one.
      throw new PermanentCompactionFailure('response_invalid');
    }

    // Prompt-injection guard: filter LLM-returned supersedes IDs against the
    // actual candidate set. Prevents injected content from marking unrelated
    // entries as superseded.
    const candidateIds = new Set(candidates.map(c => c.id));
    const droppedIds = result.supersedes.filter(id => !candidateIds.has(id));
    if (droppedIds.length > 0) {
      log(
        `prompt-injection guard: dropped ${droppedIds.length} supersedes ID(s) not in ` +
        `candidate set for entry ${safeId}: ${droppedIds.join(', ')}`,
      );
    }
    const injectionFiltered = result.supersedes.filter(id => candidateIds.has(id));

    // Structural evidence gate (issue #87): candidates are retrieved by
    // embedding similarity — shared vocabulary — but superseding an entry
    // hides it from active recall, so it demands evidence of a shared SUBJECT
    // (common topic tag or named entity). A vocabulary-adjacent entry about a
    // different repo/project must never be superseded; rejections are logged
    // so a mislink attempt is visible in the daemon log.
    const db = getCortexDb(job.cortex);
    const newEntryTopicsRow = db.prepare(
      'SELECT topics_json FROM memories WHERE id = ?',
    ).get(job.entry_id) as { topics_json: string | null } | undefined;
    const minPairCosine = getConfig().compaction?.supersedeMinCosine ?? SUPERSEDE_MIN_COSINE_DEFAULT;
    const gate = gateSupersedes(
      { content: newEntry.content, topics: parseTopicsJson(newEntryTopicsRow?.topics_json) },
      injectionFiltered,
      (id) => {
        const candidate = candidates.find(c => c.id === id);
        return candidate
          ? { content: candidate.content, topics: candidate.topics, similarity: similarityById.get(id) }
          : undefined;
      },
      minPairCosine,
    );
    for (const rejection of gate.rejected) {
      log(
        `supersession evidence gate: rejected supersedes ${rejection.id} for entry ${safeId} ` +
        `(${rejection.reason}) — entry stays active`,
      );
    }

    // Time-order guard (think-cli#121): an entry can only supersede entries
    // written before it. At write time every candidate is older, so this
    // changes nothing; a backfill compacts OLD entries against the whole
    // index, and without the guard a months-old entry could hide the newer
    // entry that replaced it.
    const accepted: string[] = [];
    for (const id of gate.accepted) {
      const candidate = candidates.find(c => c.id === id);
      if (candidate === undefined) continue; // the gate only accepts candidate ids
      if (candidate.ts > newEntry.ts) {
        log(
          `supersession time-order guard: rejected supersedes ${sanitizeForLog(id)} for entry ${safeId} ` +
          `(target is newer than the entry) — entry stays active`,
        );
        continue;
      }
      accepted.push(id);
    }
    const safeResult = { ...result, supersedes: accepted };

    const { applyCompaction } = await import('./apply.js');
    const applied = await applyCompaction(
      { id: job.entry_id, ts: newEntry.ts, content: newEntry.content },
      safeResult,
      job.cortex,
      // An explicit `--no-apply-supersedes` asks for proposals whatever the
      // setting says; otherwise the setting decides (think-cli#133).
      { supersedes: options.applySupersedes === false ? 'hold' : supersedesModeFromConfig() },
    );
    return {
      result: 'compacted',
      compactedId: applied.compactedId,
      supersedesApplied: applied.applied.length,
      supersedesProposed: applied.proposed.length,
    };
  }

  /**
   * Compact one entry now, outside the queue (think-cli#121). The path
   * `think compaction backfill` drives, one entry per call, so the CLI can
   * report progress and stop between entries.
   *
   * Never throws for a compaction failure: the failure is classified and
   * returned. A content fault marks the entry `permanently_skipped` exactly as
   * the queue would; an outage, a config gap or a transient error leaves the
   * entry's status alone so it stays eligible.
   *
   * Returns `busy` when the entry is already queued or being processed.
   */
  async runOne(
    entry_id: string,
    cortex: string,
    options: { applySupersedes?: boolean } = {},
  ): Promise<RunOneResult> {
    const key = jobKey(entry_id, cortex);
    if (this.pending.has(key)) return { result: 'busy' };
    this.pending.add(key);
    try {
      const outcome = await this.runCompactionPipeline({ entry_id, cortex }, options);
      if (outcome.result !== 'disabled') {
        setCompactionStatus(entry_id, cortex, 'completed');
      }
      return outcome;
    } catch (err: unknown) {
      const failure = classifyCompactionError(err);
      const message = sanitizeForLog(err instanceof Error ? err.message : String(err));
      if (failure === 'content') {
        setCompactionStatus(entry_id, cortex, 'permanently_skipped', 'content-fault');
        log(`[ERROR] compaction permanently skipped for entry ${sanitizeForLog(entry_id)} (reason=content-fault): ${message} (cortex=${sanitizeForLog(cortex)})`);
      } else {
        log(`backfill: compaction of entry ${sanitizeForLog(entry_id)} failed (${failure}): ${message} (cortex=${sanitizeForLog(cortex)})`);
      }
      return { result: 'failed', failure, message };
    } finally {
      this.pending.delete(key);
    }
  }
}

/**
 * What the pipeline did with one entry. `disabled`: the kill-switch drained
 * the job without deciding anything. `done`: the test pipeline override ran.
 */
export type CompactionOutcome =
  | { result: 'compacted'; compactedId: string; supersedesApplied: number; supersedesProposed: number }
  | { result: 'triage-skipped' | 'no-candidates' | 'not-found' | 'already-compacted' | 'disabled' | 'done' };

export type RunOneResult =
  | CompactionOutcome
  | { result: 'busy' }
  | { result: 'failed'; failure: CompactionFailureKind; message: string };

/** What the triage gate decided for one entry, before any LLM call. */
export type PreparedCompaction =
  | { state: 'not-found' }
  | { state: 'triage-skipped'; maxSimilarity: number; threshold: number }
  | { state: 'no-candidates' }
  | {
      state: 'ready';
      newEntry: NewEntry;
      candidates: CandidateEntry[];
      similarityById: Map<string, number>;
    };

/**
 * The read-only front half of the pipeline: load the entry, run the triage
 * gate, and collect the candidate entries the prompt would be built from.
 * No LLM call, no write. Shared by the pipeline and by
 * `think compaction backfill --dry-run`, so the dry run reports exactly the
 * decision the real run would make against the same index.
 */
export function prepareCompaction(entryId: string, cortex: string): PreparedCompaction {
  // Read the entry content + embedding from L2 (inserted by the sync handler).
  const entryWithEmbedding = readEntryWithEmbeddingFromL2(entryId, cortex);
  if (entryWithEmbedding === null) return { state: 'not-found' };
  const { newEntry, embedding } = entryWithEmbedding;

  // ── Triage gate (AGT-300) ───────────────────────────────────────────────
  // If the embedding is available, check whether any existing entry in the
  // same cortex is similar enough to warrant compaction. If not, the new
  // entry is net-new on its topic and the LLM call is unnecessary.
  let triageOthers: Array<{ id: string; similarity: number }> = [];
  if (embedding !== null) {
    const threshold = getConfig().compaction?.triageThreshold ?? TRIAGE_THRESHOLD_DEFAULT;
    const triageResults = searchVectors(cortex, embedding, TRIAGE_TOP_K + 1);

    // Exclude the entry itself from the candidate list (it may appear in the
    // results if its embedding was indexed before the triage check ran).
    triageOthers = triageResults.filter(c => c.id !== entryId);

    const maxSimilarity = triageOthers.length > 0
      ? Math.max(...triageOthers.map(c => c.similarity))
      : -1;
    if (maxSimilarity < threshold) return { state: 'triage-skipped', maxSimilarity, threshold };
  }

  // Fetch full candidate content + topics from L2 for the compaction prompt.
  // This also handles the no-embedding case: when triageOthers is empty
  // (because the embedding was null and the triage gate was skipped),
  // candidates will be empty. With no context to compact against, there is
  // nothing to do.
  const db = getCortexDb(cortex);
  const candidateStmt = db.prepare(
    `SELECT id, ts, content, topics_json FROM memories
     WHERE id = ? AND deleted_at IS NULL AND superseded_at IS NULL`,
  );
  const candidates: CandidateEntry[] = [];
  for (const c of triageOthers) {
    const row = candidateStmt.get(c.id) as
      { id: string; ts: string; content: string; topics_json: string | null } | undefined;
    if (row) {
      candidates.push({
        id: row.id,
        ts: row.ts,
        content: row.content,
        topics: row.topics_json ? (JSON.parse(row.topics_json) as string[]) : [],
      });
    }
  }
  if (candidates.length === 0) return { state: 'no-candidates' };

  return {
    state: 'ready',
    newEntry,
    candidates,
    similarityById: new Map(triageOthers.map(c => [c.id, c.similarity])),
  };
}

function jobKey(entryId: string, cortex: string): string {
  return `${cortex}\u0000${entryId}`;
}

// ---------------------------------------------------------------------------
// Startup backfill
// ---------------------------------------------------------------------------

/** How one backfill pass picks entries. */
export interface BackfillPassOptions {
  /** Whose entries to pick up. `off` enqueues nothing. */
  mode: StartupBackfillMode;
  /** Most entries enqueued per cortex. */
  cap: number;
  /** Whose entries count as this machine's own. */
  own: OwnIdentity;
  /** Which pass this is, for the log line. */
  label: 'startup' | 'designated';
}

/** `compaction.supersedes`, local over team (think-cli#133). */
export function supersedesModeFromConfig(): SupersedesMode {
  return resolveSupersedesMode(
    getConfig().compaction,
    appliedTeamSettings()?.settings.compaction?.supersedes,
  ).mode;
}

/** The pass settings from config: `compaction.startupBackfill` and its cap. */
export function backfillPassFromConfig(): BackfillPassOptions {
  const config = getConfig();
  const resolved = resolveBackfillConfig(
    config.compaction,
    appliedTeamSettings()?.settings.compaction?.startupBackfill,
  );
  return {
    mode: resolved.mode,
    cap: resolved.cap,
    own: ownIdentityFromConfig(),
    label: 'startup',
  };
}

/**
 * Scan each cortex for raw `kind=memory` L1 entries that still need
 * compaction and enqueue them, newest first, up to the cap per cortex. Runs
 * at daemon startup, and periodically on a designated compactor. Older
 * entries are reached by later passes or by `think compaction backfill`.
 *
 * What counts as "still needs compaction" is defined once, in
 * `lib/compaction-scan.ts`: a raw entry with no compaction (local link or an
 * L1 compaction line from any peer) that this machine has not finished with
 * (`completed`) or given up on (`permanently_skipped` — those come back only
 * through `think compaction retry`).
 *
 * `compaction.startupBackfill` (think-cli#121) decides whose entries are
 * picked up: every author's (`all`, the default), only this machine's own
 * (`own`), or none (`off`). Compacting another author's entry writes to the
 * shared cortex with this machine's model, so whenever that happens the pass
 * says so in the log, with the count per author.
 *
 * @param queue     The CompactionQueue to enqueue jobs into.
 * @param cortexes  List of cortex names to scan (from config.cortex.active or
 *                  an explicit list for multi-cortex support).
 * @param options   Pass settings. Defaults to the configured startup pass.
 * @returns How many entries were enqueued across all cortexes.
 */
export function scanAndEnqueueUncompacted(
  queue: CompactionQueue,
  cortexes: string[],
  options: BackfillPassOptions = backfillPassFromConfig(),
): number {
  if (options.mode === 'off') {
    log(`${options.label} backfill: off (compaction.startupBackfill) — no uncompacted entries enqueued`);
    return 0;
  }

  let total = 0;
  for (const cortex of cortexes) {
    let safeCortex: string;
    try {
      safeCortex = sanitizeName(cortex);
    } catch {
      // Invalid cortex name — skip silently
      continue;
    }

    const scan = scanUncompacted(safeCortex, {
      limit: options.cap,
      keep: 'newest',
      ...(options.mode === 'own' ? { ownOnly: options.own } : {}),
    });

    const othersByAuthor = new Map<string, number>();
    let enqueued = 0;
    for (const entry of scan.entries) {
      if (!queue.enqueue(entry.id, safeCortex)) continue;
      enqueued += 1;
      if (!isOwnEntry(entry, options.own)) {
        othersByAuthor.set(entry.author, (othersByAuthor.get(entry.author) ?? 0) + 1);
      }
    }
    total += enqueued;
    if (enqueued === 0) continue;

    const logCortex = sanitizeForLog(safeCortex);
    const capMsg = scan.totalMatching > scan.entries.length
      ? ` (cap reached, ${scan.totalMatching - scan.entries.length} more waiting — run 'think compaction backfill' to work them off)`
      : '';
    log(`${options.label} backfill: enqueued ${enqueued} uncompacted entries for cortex '${logCortex}'${capMsg}`);

    if (othersByAuthor.size > 0) {
      const others = [...othersByAuthor.values()].reduce((a, b) => a + b, 0);
      const authors = [...othersByAuthor.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([author, n]) => `${sanitizeForLog(author)}: ${n}`)
        .join(', ');
      log(
        `${options.label} backfill: ${others} of those ${enqueued} entries in cortex '${logCortex}' were written by other authors ` +
        `(${authors}). They will be compacted with this machine's model and the results written to the shared cortex. ` +
        `Set compaction.startupBackfill to "own" or "off" to stop this.`,
      );
    }
  }
  return total;
}

/**
 * Clear the statuses a stopped daemon left behind (think-cli#120).
 *
 * The queue lives in memory, so when this runs — at daemon startup, before
 * anything is enqueued — a row that says `queued`, `running` or `deferred`
 * cannot belong to a live run: nothing is running yet. Left alone, a
 * `running` row stays `running` for good.
 *
 * `queued` rows are cleared (pending); the startup scan re-enqueues the ones
 * inside its cap. Rows that were actually in progress — `running` and
 * `deferred` — are returned so the caller can put them straight back in the
 * queue instead of leaving them to the cap.
 *
 * Returns the counts cleared per status and the interrupted ids, newest
 * first. Never throws: an unavailable DB yields zeros.
 */
export function resetInterruptedCompactions(cortexName: string): {
  running: number;
  deferred: number;
  queued: number;
  interruptedIds: string[];
} {
  const none = { running: 0, deferred: 0, queued: 0, interruptedIds: [] as string[] };
  try {
    const db = getCortexDb(cortexName);
    const rows = db.prepare(
      "SELECT id, compaction_status AS status FROM memories WHERE compaction_status IN ('queued', 'running', 'deferred') ORDER BY ts DESC",
    ).all() as { id: string; status: string }[];
    if (rows.length === 0) return none;

    db.prepare(
      "UPDATE memories SET compaction_status = NULL WHERE compaction_status IN ('queued', 'running', 'deferred')",
    ).run();

    const out = { ...none, interruptedIds: [] as string[] };
    for (const row of rows) {
      if (row.status === 'running') out.running += 1;
      else if (row.status === 'deferred') out.deferred += 1;
      else out.queued += 1;
      if (row.status !== 'queued') out.interruptedIds.push(row.id);
    }
    return out;
  } catch {
    return none;
  }
}

/**
 * Startup step for one cortex: clear stale statuses, then re-queue the
 * entries that were in progress when the daemon stopped. Entries that are
 * already compacted, deleted or gone are filtered out by the pipeline.
 *
 * The re-queue follows `compaction.startupBackfill` like every other
 * automatic pickup: `off` re-queues nothing (the statuses are still cleared,
 * so the entries are pending, not stuck), and `own` re-queues only this
 * machine's own entries.
 *
 * It is also held to `cap`, newest first. One daemon leaves at most a few
 * rows in progress, but versions through 3.5.0 left a row `running` every
 * time a compaction was refused for lack of consent, so an index can hold
 * thousands of them. Re-queueing all of those would start that many LLM calls
 * on the first start after an upgrade. The rest are cleared to pending and
 * reached by later starts or `think compaction backfill`.
 */
export function recoverInterruptedCompactions(
  queue: CompactionQueue,
  cortexName: string,
  options: Pick<BackfillPassOptions, 'mode' | 'own' | 'cap'> = backfillPassFromConfig(),
): void {
  const reset = resetInterruptedCompactions(cortexName);
  const total = reset.running + reset.deferred + reset.queued;
  if (total === 0) return;

  let requeued = 0;
  let capped = false;
  if (options.mode !== 'off') {
    const authorOf = makeAuthorLookup(cortexName);
    for (const id of reset.interruptedIds) {
      if (requeued >= options.cap) {
        capped = true;
        break;
      }
      if (options.mode === 'own') {
        const entry = authorOf(id);
        if (entry === null || !isOwnEntry(entry, options.own)) continue;
      }
      if (queue.enqueue(id, cortexName)) requeued += 1;
    }
  }
  log(
    `startup: cleared stale compaction status on ${total} entries in cortex '${sanitizeForLog(cortexName)}' ` +
    `(running=${reset.running}, deferred=${reset.deferred}, queued=${reset.queued}); re-queued ${requeued} interrupted` +
    (capped
      ? ` (cap ${options.cap}; the rest are pending — later starts or 'think compaction backfill' work them off)`
      : ''),
  );
}

function makeAuthorLookup(
  cortexName: string,
): (id: string) => { author: string; originPeerId: string | null } | null {
  try {
    const stmt = getCortexDb(cortexName).prepare('SELECT author, origin_peer_id FROM memories WHERE id = ?');
    return (id) => {
      const row = stmt.get(id) as { author: string; origin_peer_id: string | null } | undefined;
      return row === undefined ? null : { author: row.author, originPeerId: row.origin_peer_id };
    };
  } catch {
    return () => null;
  }
}

// ---------------------------------------------------------------------------
// DB helpers for compaction_status (AGT-302)
// ---------------------------------------------------------------------------

/**
 * Set the `compaction_status` column on an L2 memories row, and with it the
 * skip reason: recorded for `permanently_skipped`, cleared for every other
 * status. `null` returns the entry to pending.
 * Silently no-ops if the DB or row is unavailable — L2 is derived and
 * the queue continues regardless of whether this write succeeds.
 */
function setCompactionStatus(
  entryId: string,
  cortexName: string,
  status: CompactionStatus | null,
  skipReason: CompactionSkipReason | null = null,
): void {
  try {
    const db = getCortexDb(cortexName);
    db.prepare('UPDATE memories SET compaction_status = ?, compaction_skip_reason = ? WHERE id = ?')
      .run(status, status === 'permanently_skipped' ? skipReason : null, entryId);
  } catch {
    // Non-fatal — L2 status is advisory; the queue's in-memory state is authoritative.
  }
}

/** True when a compaction of this raw entry is recorded on this machine. */
function hasCompactionLink(entryId: string, cortexName: string): boolean {
  try {
    const db = getCortexDb(cortexName);
    return db.prepare('SELECT 1 FROM compaction_links WHERE raw_id = ? LIMIT 1').get(entryId) !== undefined;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// L2 readers
// ---------------------------------------------------------------------------

/**
 * Read an entry's content, timestamp, and embedding from the L2 memories
 * table. Returns null when the entry is not found.
 *
 * The embedding column was added in AGT-278 and is nullable — rows without
 * an embedding return `embedding: null`, which causes the triage gate to
 * skip the similarity check and proceed directly to the LLM path.
 */
function readEntryWithEmbeddingFromL2(
  entryId: string,
  cortexName: string,
): { newEntry: NewEntry; embedding: Float32Array | null } | null {
  try {
    const db = getCortexDb(cortexName);
    const row = db.prepare(
      'SELECT ts, content, embedding FROM memories WHERE id = ? AND deleted_at IS NULL',
    ).get(entryId) as { ts: string; content: string; embedding: Uint8Array | null } | undefined;

    if (row === undefined) return null;

    let embedding: Float32Array | null = null;
    if (row.embedding !== null && row.embedding.byteLength > 0) {
      embedding = new Float32Array(
        row.embedding.buffer,
        row.embedding.byteOffset,
        row.embedding.byteLength / 4,
      );
    }

    return { newEntry: { ts: row.ts, content: row.content }, embedding };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/** Millisecond sleep — used by the worker poll loop and backoff delays. */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Write a timestamped compaction-queue line to both stderr and daemon.log. */
function log(msg: string): void {
  daemonLog('compaction-queue', msg);
}

// ---------------------------------------------------------------------------
// Module-level singleton
// ---------------------------------------------------------------------------

/**
 * Process-global compaction queue instance. Imported by the sync handler
 * (to enqueue after L1+L2 write) and the status handler (to read queue depth).
 *
 * The singleton is created at module load time. The daemon calls
 * `compactionQueue.start()` during startup (after socket bind).
 */
export const compactionQueue = new CompactionQueue();

// ---------------------------------------------------------------------------
// DB query helpers for the status endpoint (AGT-302)
// ---------------------------------------------------------------------------

/**
 * Count entries with `compaction_status = 'permanently_skipped'` for a given
 * cortex. Returns 0 when the DB is unavailable or the column does not exist.
 * Used by the daemon status endpoint to surface the count per cortex.
 */
export function getPermanentlySkippedCount(cortexName: string): number {
  try {
    const db = getCortexDb(cortexName);
    const row = db.prepare(
      "SELECT COUNT(*) AS cnt FROM memories WHERE compaction_status = 'permanently_skipped'",
    ).get() as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  } catch {
    return 0;
  }
}

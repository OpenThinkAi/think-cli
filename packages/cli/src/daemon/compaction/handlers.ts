/**
 * Daemon RPC handlers for `think compaction …` (think-cli#120, #121).
 *
 * These run in the daemon because the daemon owns the compaction queue: a
 * re-queue has to land in the live in-memory queue, not just flip a status
 * column that nothing is watching.
 *
 * Every handler validates its params here, whatever the CLI already checked:
 * the socket is the boundary that touches the data.
 */

import fs from 'node:fs';
import { getCortexDb } from '../../db/engrams.js';
import { getConfig } from '../../lib/config.js';
import {
  parseRetryReason,
  type RetryReason,
  BACKFILL_DEFAULT_LIMIT,
  BACKFILL_MAX_LIMIT,
  RETRY_MAX_LIMIT,
} from '../../lib/compaction-filters.js';
import { EntryFilterError, parseDateBound, parseLimit } from '../../lib/entry-filters.js';
import { isOwnEntry, ownIdentityFromConfig, scanUncompacted } from '../../lib/compaction-scan.js';
import { OP_COMPACTION, describeOperationTarget, type CortexConfigSlice } from '../../lib/llm/router.js';
import { effectiveLlmConfig } from '../../lib/team-settings.js';
import { getIndexDbPath, sanitizeName } from '../../lib/paths.js';
import { sanitizeForLog } from '../../lib/sanitize.js';
import type { SupersedesMode } from '../../lib/compaction-config.js';
import { daemonLog } from '../log.js';
import { COMPACTION_MAX_OUTPUT_TOKENS, estimateCompactionInputTokens } from './call.js';
import {
  compactionQueue,
  prepareCompaction,
  supersedesModeFromConfig,
  type RunOneResult,
} from './queue.js';

export { BACKFILL_DEFAULT_LIMIT, BACKFILL_MAX_LIMIT, RETRY_MAX_LIMIT };

export interface CompactionRetryResult {
  /** `permanently_skipped` entries matching the filters. */
  matched: number;
  /** The same entries by recorded reason. */
  by_reason: Record<RetryReason, number>;
  /** How many were put back in the queue (0 on a dry run). */
  requeued: number;
  /** Matching entries left alone because `limit` was reached. */
  over_limit: number;
  dry_run: boolean;
}

function requireCortex(params: Record<string, unknown>): string {
  const cortexRaw = params['cortex'];
  if (typeof cortexRaw !== 'string' || cortexRaw.length === 0) {
    throw new Error("invalid field 'cortex': must be a non-empty string");
  }
  const safeCortex = sanitizeName(cortexRaw);
  if (!fs.existsSync(getIndexDbPath(safeCortex))) {
    throw new Error(`cortex '${safeCortex}' not found`);
  }
  return safeCortex;
}

function optionalString(params: Record<string, unknown>, field: string): string | undefined {
  const value = params[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`invalid field '${field}': must be a non-empty string`);
  }
  return value.trim();
}

/** Re-throw a filter problem as the plain Error the RPC layer reports. */
function parseOrThrow<T>(parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    if (err instanceof EntryFilterError) throw new Error(err.message);
    throw err;
  }
}

/**
 * `compaction_retry` — put `permanently_skipped` entries back in the queue.
 *
 * Params: cortex (required); dry_run (boolean); since (date or ISO
 * timestamp, inclusive); author; reason (`retries-exhausted` |
 * `content-fault` | `unrecorded`); limit (1..RETRY_MAX_LIMIT).
 *
 * `unrecorded` selects rows skipped before the reason was stored (think
 * 3.5.0 and earlier), which have no way to say why they were skipped.
 *
 * A dry run reads only. A real run clears nothing itself: each entry goes
 * through `CompactionQueue.enqueue`, which sets `queued` and clears the
 * reason, oldest first. Refused while `compaction.enabled` is false, because
 * the queue would then drain the entries back to pending without compacting
 * them and the record that they had been skipped would be lost.
 */
export function handleCompactionRetry(params: Record<string, unknown>): CompactionRetryResult {
  const safeCortex = requireCortex(params);
  const dryRun = params['dry_run'] === true;
  const sinceRaw = optionalString(params, 'since');
  const author = optionalString(params, 'author');
  const reasonRaw = optionalString(params, 'reason');
  const since = sinceRaw === undefined ? undefined : parseOrThrow(() => parseDateBound(sinceRaw, 'since'));
  const reason = reasonRaw === undefined ? undefined : parseOrThrow(() => parseRetryReason(reasonRaw));
  const limitRaw = params['limit'];
  const limit = limitRaw === undefined || limitRaw === null
    ? RETRY_MAX_LIMIT
    : parseOrThrow(() => parseLimit(limitRaw as string | number, RETRY_MAX_LIMIT));

  if (!dryRun && getConfig().compaction?.enabled === false) {
    throw new Error(
      'compaction is disabled on this machine (compaction.enabled is false), so nothing would be compacted. ' +
      'Enable it first, or use --dry-run to count.',
    );
  }

  const where: string[] = ["compaction_status = 'permanently_skipped'", 'deleted_at IS NULL'];
  const args: string[] = [];
  if (since !== undefined) {
    where.push('ts >= ?');
    args.push(since);
  }
  if (author !== undefined) {
    where.push('author = ?');
    args.push(author);
  }
  if (reason === 'unrecorded') {
    where.push('compaction_skip_reason IS NULL');
  } else if (reason !== undefined) {
    where.push('compaction_skip_reason = ?');
    args.push(reason);
  }

  const db = getCortexDb(safeCortex);
  const rows = db.prepare(
    `SELECT id, compaction_skip_reason AS reason FROM memories WHERE ${where.join(' AND ')} ORDER BY ts ASC, id ASC`,
  ).all(...args) as { id: string; reason: string | null }[];

  const byReason: Record<RetryReason, number> = { 'retries-exhausted': 0, 'content-fault': 0, unrecorded: 0 };
  for (const row of rows) {
    if (row.reason === 'retries-exhausted' || row.reason === 'content-fault') byReason[row.reason] += 1;
    else byReason.unrecorded += 1;
  }

  let requeued = 0;
  if (!dryRun) {
    for (const row of rows.slice(0, limit)) {
      if (compactionQueue.enqueue(row.id, safeCortex)) requeued += 1;
    }
    daemonLog(
      'compaction-queue',
      `retry: re-queued ${requeued} of ${rows.length} permanently skipped entries in cortex '${sanitizeForLog(safeCortex)}'` +
      ` (retries-exhausted=${byReason['retries-exhausted']}, content-fault=${byReason['content-fault']}, unrecorded=${byReason.unrecorded})`,
    );
  }

  return {
    matched: rows.length,
    by_reason: byReason,
    requeued,
    over_limit: Math.max(0, rows.length - limit),
    dry_run: dryRun,
  };
}

// ---------------------------------------------------------------------------
// Backfill (think-cli#121)
// ---------------------------------------------------------------------------


export interface BackfillPlanEntry {
  id: string;
  ts: string;
  author: string;
}

export interface BackfillEstimate {
  /** Entries the triage gate would send to the LLM. */
  would_compact: number;
  /** Entries the triage gate would settle without an LLM call. */
  triage_skipped: number;
  /** Entries with no usable candidates (also no LLM call). */
  no_candidates: number;
  /** Estimated input tokens across the `would_compact` calls. */
  input_tokens: number;
  /** Upper bound on output tokens across those calls. */
  max_output_tokens: number;
  /** The provider and model the calls would go to, as configured now. */
  provider: string;
}

export interface CompactionBackfillPlan {
  /** Uncompacted entries matching the filters, before `limit`. */
  total_matching: number;
  /** The entries this run takes, oldest first (at most `limit`). */
  entries: BackfillPlanEntry[];
  /** Selected entries by author. */
  by_author: Record<string, number>;
  /** Selected entries not written by this machine's author or peer. */
  other_authors: number;
  /** Matching entries left out because this machine's index lacks them. */
  not_indexed: number;
  limit: number;
  /** False when `compaction.enabled` is false: a run would compact nothing. */
  compaction_enabled: boolean;
  /** `compaction.supersedes` on this machine: what a run does with proposed supersessions. */
  supersedes: SupersedesMode;
  /** Present when `estimate: true` was asked for. */
  estimate?: BackfillEstimate;
}

/** The provider the compaction operation resolves to, for display only. */
function describeCompactionProvider(): string {
  const cfg = getConfig().cortex as CortexConfigSlice | undefined;
  // The same effective config the call resolves through, team defaults included.
  const target = describeOperationTarget(OP_COMPACTION, effectiveLlmConfig(cfg?.llm));
  if (target.provider === null) return 'none selected (set cortex.llm.default or cortex.llm.operations.compaction)';
  const model = target.model || 'no model set';
  // Plain Anthropic with no registry is reported as provider `anthropic`: do not print the kind twice.
  return target.provider === target.kind ? `${target.provider} (${model})` : `${target.provider} (${target.kind}, ${model})`;
}

/**
 * `compaction_backfill_plan` — which entries a backfill would take, and
 * optionally what it would cost in tokens. Reads only: no LLM call, no write
 * to L1 or L2, nothing enqueued.
 *
 * Params: cortex (required); since / until (date or ISO timestamp; since
 * inclusive, until exclusive, a bare `until` date includes that day);
 * author; limit (1..BACKFILL_MAX_LIMIT, default BACKFILL_DEFAULT_LIMIT);
 * estimate (boolean) — run the triage gate over the selected entries and
 * estimate tokens for the ones that would reach the LLM.
 *
 * Entries are taken oldest first, so a backlog is worked off in the order it
 * was written and repeated runs with the same filters move forward.
 *
 * The estimate describes the index as it is now. Each compaction a real run
 * writes changes what later entries are compared against, so the real counts
 * can differ; it is a planning figure, not a promise.
 */
export function handleCompactionBackfillPlan(params: Record<string, unknown>): CompactionBackfillPlan {
  const safeCortex = requireCortex(params);
  const sinceRaw = optionalString(params, 'since');
  const untilRaw = optionalString(params, 'until');
  const author = optionalString(params, 'author');
  const since = sinceRaw === undefined ? undefined : parseOrThrow(() => parseDateBound(sinceRaw, 'since'));
  const until = untilRaw === undefined ? undefined : parseOrThrow(() => parseDateBound(untilRaw, 'until'));
  if (since !== undefined && until !== undefined && since >= until) {
    throw new Error('--since must be earlier than --until');
  }
  const limitRaw = params['limit'];
  const limit = limitRaw === undefined || limitRaw === null
    ? BACKFILL_DEFAULT_LIMIT
    : parseOrThrow(() => parseLimit(limitRaw as string | number, BACKFILL_MAX_LIMIT));

  // Unlimited scan, then take the oldest `limit` that this index can
  // actually compact (an entry L2 has not indexed yet has no embedding).
  const scan = scanUncompacted(safeCortex, { since, until, author });
  const indexed = scan.entries.filter((entry) => entry.indexed);
  const selected = indexed.slice(0, limit);

  const own = ownIdentityFromConfig();
  const byAuthor: Record<string, number> = {};
  let otherAuthors = 0;
  for (const entry of selected) {
    byAuthor[entry.author] = (byAuthor[entry.author] ?? 0) + 1;
    if (!isOwnEntry(entry, own)) otherAuthors += 1;
  }

  const plan: CompactionBackfillPlan = {
    total_matching: scan.totalMatching,
    entries: selected.map((entry) => ({ id: entry.id, ts: entry.ts, author: entry.author })),
    by_author: byAuthor,
    other_authors: otherAuthors,
    not_indexed: scan.entries.length - indexed.length,
    limit,
    compaction_enabled: getConfig().compaction?.enabled !== false,
    supersedes: supersedesModeFromConfig(),
  };

  if (params['estimate'] === true) {
    const estimate: BackfillEstimate = {
      would_compact: 0,
      triage_skipped: 0,
      no_candidates: 0,
      input_tokens: 0,
      max_output_tokens: 0,
      provider: describeCompactionProvider(),
    };
    for (const entry of selected) {
      const prepared = prepareCompaction(entry.id, safeCortex);
      if (prepared.state === 'ready') {
        estimate.would_compact += 1;
        estimate.input_tokens += estimateCompactionInputTokens(prepared.newEntry, prepared.candidates);
        estimate.max_output_tokens += COMPACTION_MAX_OUTPUT_TOKENS;
      } else if (prepared.state === 'triage-skipped') {
        estimate.triage_skipped += 1;
      } else {
        estimate.no_candidates += 1;
      }
    }
    plan.estimate = estimate;
  }

  return plan;
}


/**
 * `compaction_run_one` — compact one entry now, outside the queue. The CLI
 * calls it once per planned entry, so a backfill is a sequence of short,
 * bounded calls it can report on and stop between.
 *
 * Params: cortex (required); id (required); apply_supersedes (boolean,
 * default true) — false records the proposed supersessions for review
 * instead of hiding the entries. True, or absent, follows
 * `compaction.supersedes`.
 *
 * `announce_others` (number, optional): when the CLI starts a run that
 * includes other authors' entries it passes the count once, so the daemon
 * log records that this machine compacted them.
 */
export async function handleCompactionRunOne(params: Record<string, unknown>): Promise<RunOneResult> {
  const safeCortex = requireCortex(params);
  const id = params['id'];
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error("invalid field 'id': must be a non-empty string");
  }
  const applySupersedes = params['apply_supersedes'] !== false;

  const announce = params['announce_others'];
  if (typeof announce === 'number' && announce > 0) {
    daemonLog(
      'compaction-queue',
      `backfill: a \`think compaction backfill\` run is compacting ${Math.floor(announce)} entries written by other authors ` +
      `in cortex '${sanitizeForLog(safeCortex)}' with this machine's model` +
      (applySupersedes ? '' : ' (supersessions recorded as proposals, not applied)'),
    );
  }

  return compactionQueue.runOne(id, safeCortex, { applySupersedes });
}

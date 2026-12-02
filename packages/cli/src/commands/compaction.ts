/**
 * `think compaction` — compact entries by hand (think-cli#120, #121). Nothing
 * else compacts: writing a memory queues nothing and the daemon picks nothing
 * up by itself (think 4.0, AGT-2853).
 *
 *   think compaction retry     — re-queue entries compaction gave up on
 *   think compaction backfill  — compact a backlog of raw entries, in stages
 *
 * Compaction runs in the daemon, which owns the queue, so these commands talk
 * to it over the daemon socket (like `think delete` and `think forget`) and
 * need it running.
 *
 * Command shape: a noun-anchored subcommand group, the same pattern as
 * `think supersession` and `think cortex`.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { getConfig } from '../lib/config.js';
import {
  RETRY_REASONS,
  parseRetryReason,
  BACKFILL_DEFAULT_LIMIT,
  BACKFILL_MAX_LIMIT,
  RETRY_MAX_LIMIT,
} from '../lib/compaction-filters.js';
import { EntryFilterError, parseDateBound, parseLimit } from '../lib/entry-filters.js';
import { connectDaemon, DaemonUnavailableError } from '../lib/daemon-client.js';
import type { CompactionBackfillPlan, CompactionRetryResult } from '../daemon/compaction/handlers.js';
import type { RunOneResult } from '../daemon/compaction/queue.js';

function resolveCortex(cmd: Command): string | null {
  const globalOpts = cmd.optsWithGlobals() as { cortex?: string };
  return globalOpts.cortex ?? getConfig().cortex?.active ?? null;
}

function fail(message: string): void {
  console.error(chalk.red(message));
  process.exitCode = 1;
}

/**
 * Call one daemon method, turning the two failures a user can act on (no
 * daemon; a daemon older than this command) into plain instructions.
 * Returns `null` after reporting an error.
 */
async function callDaemon<T>(
  label: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number,
): Promise<T | null> {
  try {
    const client = await connectDaemon();
    try {
      return (await client.call(method, params, timeoutMs)) as T;
    } finally {
      try { client.close(); } catch { /* best-effort */ }
    }
  } catch (err) {
    if (err instanceof DaemonUnavailableError) {
      fail(`${label}: the daemon is required (it owns the compaction queue). Start it with: think daemon start`);
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      const hint = /unknown method|method not found/i.test(msg)
        ? ' (the running daemon predates this command; restart it with: think daemon stop && think daemon start)'
        : '';
      fail(`${label}: ${msg}${hint}`);
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// retry
// ---------------------------------------------------------------------------

interface RetryFlags {
  dryRun?: boolean;
  since?: string;
  author?: string;
  reason?: string;
  limit?: string;
}

const retrySubcommand = new Command('retry')
  .description('Re-queue entries that compaction permanently skipped')
  .option('--dry-run', 'Count the matching entries by reason; change nothing')
  .option('--since <date>', 'Only entries written on or after this date (YYYY-MM-DD or ISO timestamp)')
  .option('--author <name>', 'Only entries by this author')
  .option('--reason <reason>', `Only entries skipped for this reason: ${RETRY_REASONS.join(' | ')}`)
  .option('--limit <n>', `Re-queue at most this many, oldest first (1-${RETRY_MAX_LIMIT})`)
  .addHelpText(
    'after',
    `
An entry is permanently skipped when compaction gave up on it. It then stays
raw, and never takes part in supersession, until it is re-queued here.

Reasons:
  retries-exhausted  the provider kept failing (errors or timeouts)
  content-fault      the provider answered but the result was unusable
  unrecorded         skipped by think 3.5.0 or earlier, which did not store why

Retrying makes LLM calls with this machine's compaction provider and writes
the compacted entries to the cortex. Use --dry-run first.`,
  )
  .action(async function (this: Command, flags: RetryFlags) {
    const cortex = resolveCortex(this);
    if (!cortex) {
      fail('Compaction retry: no active cortex. Set one with: think cortex switch <name>');
      return;
    }

    const params: Record<string, unknown> = { cortex, dry_run: flags.dryRun === true };
    try {
      // Checked here so a typo costs nothing; the daemon checks again.
      if (flags.since !== undefined) {
        parseDateBound(flags.since, 'since');
        params.since = flags.since;
      }
      if (flags.reason !== undefined) params.reason = parseRetryReason(flags.reason);
      if (flags.limit !== undefined) params.limit = parseLimit(flags.limit, RETRY_MAX_LIMIT);
    } catch (err) {
      if (err instanceof EntryFilterError) {
        fail(`Compaction retry: ${err.message}`);
        return;
      }
      throw err;
    }
    if (flags.author !== undefined) params.author = flags.author;

    const result = await callDaemon<CompactionRetryResult>('Compaction retry', 'compaction_retry', params);
    if (result === null) return;

    const badge = chalk.cyan(`[${cortex}]`);
    const reasons = result.by_reason;
    const breakdown =
      `retries-exhausted ${reasons['retries-exhausted']}, content-fault ${reasons['content-fault']}, ` +
      `unrecorded ${reasons.unrecorded}`;

    if (result.matched === 0) {
      console.log(`${badge} no permanently skipped entries match`);
      return;
    }
    if (result.dry_run) {
      console.log(`${badge} ${result.matched} permanently skipped ${result.matched === 1 ? 'entry matches' : 'entries match'} (${breakdown})`);
      console.log(chalk.dim('  dry run: nothing was re-queued'));
      return;
    }

    console.log(`${chalk.green('✓')} ${badge} re-queued ${result.requeued} of ${result.matched} permanently skipped entries (${breakdown})`);
    if (result.over_limit > 0) {
      console.log(chalk.dim(`  ${result.over_limit} more match; run again, or raise --limit`));
    }
    console.log(chalk.dim('  the daemon compacts them in the background; `think doctor` shows what is left'));
    console.log(chalk.dim('  a daemon restart drops what is still queued; `think compaction backfill` reaches it then'));
  });

// ---------------------------------------------------------------------------
// backfill
// ---------------------------------------------------------------------------

interface BackfillFlags {
  dryRun?: boolean;
  since?: string;
  until?: string;
  author?: string;
  limit?: string;
  /** commander sets this to false for `--no-apply-supersedes`. */
  applySupersedes?: boolean;
}

/** One planning or compaction call may wait on a slow local model. */
const BACKFILL_CALL_TIMEOUT_MS = 10 * 60_000;
/** Stop a run after this many entries in a row fail for an unknown reason. */
const MAX_CONSECUTIVE_FAILURES = 5;
/** Print a progress line every this many entries. */
const PROGRESS_EVERY = 25;

interface BackfillTally {
  compacted: number;
  triageSkipped: number;
  alreadyDone: number;
  supersedesApplied: number;
  supersedesProposed: number;
  failures: number;
  contentFaults: number;
}

function authorsLine(byAuthor: Record<string, number>): string {
  return Object.entries(byAuthor)
    .sort((a, b) => b[1] - a[1])
    .map(([author, n]) => `${author} ${n}`)
    .join(', ');
}

const backfillSubcommand = new Command('backfill')
  .description('Compact raw entries that were never compacted, oldest first')
  .option('--dry-run', 'Show what would be compacted and a token estimate; change nothing')
  .option('--since <date>', 'Only entries written on or after this date (YYYY-MM-DD or ISO timestamp)')
  .option('--until <date>', 'Only entries written up to this date (a bare date includes that day)')
  .option('--author <name>', 'Only entries by this author')
  .option('--limit <n>', `Take at most this many entries (1-${BACKFILL_MAX_LIMIT}, default ${BACKFILL_DEFAULT_LIMIT})`)
  .option('--no-apply-supersedes', 'Record proposed supersessions for review instead of hiding entries')
  .addHelpText(
    'after',
    `
A backfill compacts entries one at a time with this machine's compaction
provider and writes each compacted entry to the cortex, which syncs to every
peer. Work a backlog off in stages: --dry-run first, then a small --limit.

A compaction may also supersede older entries, which hides them from recall
on this machine. With --no-apply-supersedes nothing is hidden: the proposals
are kept for review. The compaction.supersedes setting does the same for
every compaction this machine runs: "hold" keeps the proposals, "off" drops
them, and neither hides anything.

  think supersession list --proposed      what the run proposed
  think supersession apply <id> | --all   hide the entries after review
  think supersession discard <id> | --all drop the proposals

Entries that passed through a backfill are not taken again. Entries a run
could not compact because the provider failed stay eligible for the next run.`,
  )
  .action(async function (this: Command, flags: BackfillFlags) {
    const cortex = resolveCortex(this);
    if (!cortex) {
      fail('Compaction backfill: no active cortex. Set one with: think cortex switch <name>');
      return;
    }

    const dryRun = flags.dryRun === true;
    const applySupersedes = flags.applySupersedes !== false;
    const planParams: Record<string, unknown> = { cortex, estimate: dryRun };
    try {
      // Checked here so a typo costs nothing; the daemon checks again.
      if (flags.since !== undefined) {
        parseDateBound(flags.since, 'since');
        planParams.since = flags.since;
      }
      if (flags.until !== undefined) {
        parseDateBound(flags.until, 'until');
        planParams.until = flags.until;
      }
      if (flags.limit !== undefined) planParams.limit = parseLimit(flags.limit, BACKFILL_MAX_LIMIT);
    } catch (err) {
      if (err instanceof EntryFilterError) {
        fail(`Compaction backfill: ${err.message}`);
        return;
      }
      throw err;
    }
    if (flags.author !== undefined) planParams.author = flags.author;

    const plan = await callDaemon<CompactionBackfillPlan>(
      'Compaction backfill',
      'compaction_backfill_plan',
      planParams,
      BACKFILL_CALL_TIMEOUT_MS,
    );
    if (plan === null) return;

    const badge = chalk.cyan(`[${cortex}]`);
    const selected = plan.entries.length;
    if (plan.total_matching === 0) {
      console.log(`${badge} no uncompacted entries match`);
      return;
    }

    console.log(
      `${badge} ${plan.total_matching} uncompacted ${plan.total_matching === 1 ? 'entry matches' : 'entries match'}; ` +
      `${dryRun ? 'a run would take' : 'taking'} the oldest ${selected} (limit ${plan.limit})`,
    );
    if (selected > 0) {
      console.log(chalk.dim(`  ${plan.entries[0].ts.slice(0, 10)} to ${plan.entries[selected - 1].ts.slice(0, 10)}; by author: ${authorsLine(plan.by_author)}`));
    }
    if (plan.not_indexed > 0) {
      console.log(chalk.dim(`  ${plan.not_indexed} matching ${plan.not_indexed === 1 ? 'entry is' : 'entries are'} not in this machine's index yet and ${plan.not_indexed === 1 ? 'is' : 'are'} left out`));
    }
    if (plan.other_authors > 0) {
      console.log(chalk.yellow(
        `  ${plan.other_authors} of the ${selected} were written by other authors. ` +
        `${dryRun ? 'A run would compact' : 'This run compacts'} them with this machine's model and ` +
        `${dryRun ? 'write' : 'writes'} the results to the shared cortex.`,
      ));
    }

    if (dryRun) {
      const est = plan.estimate;
      if (est !== undefined) {
        const settled = est.triage_skipped + est.no_candidates;
        console.log(`  would be compacted (pass the triage gate): ${est.would_compact}`);
        console.log(`  need no compaction (no LLM call):          ${settled}`);
        console.log(
          `  estimated tokens: about ${est.input_tokens.toLocaleString('en-US')} input, ` +
          `at most ${est.max_output_tokens.toLocaleString('en-US')} output, on ${est.provider}`,
        );
        console.log(chalk.dim('  no price data is built in: multiply by your provider\'s rates for a cost figure'));
        console.log(chalk.dim('  the estimate reflects the index now; each compaction changes what later entries are compared against'));
      }
      if (!plan.compaction_enabled) {
        console.log(chalk.yellow('  compaction is disabled on this machine (compaction.enabled is false); a run would compact nothing'));
      }
      console.log(chalk.dim('  dry run: nothing was compacted'));
      return;
    }

    if (!plan.compaction_enabled) {
      fail('Compaction backfill: compaction is disabled on this machine (compaction.enabled is false). Enable it first, or use --dry-run.');
      return;
    }
    if (selected === 0) return;
    // An older daemon sends no mode: it applies, as it always did.
    const supersedes = !applySupersedes ? 'hold' : (plan.supersedes ?? 'apply');
    if (!applySupersedes) {
      console.log(chalk.dim('  supersessions will be recorded as proposals, not applied'));
    } else if (supersedes === 'hold') {
      console.log(chalk.dim('  compaction.supersedes is "hold": supersessions will be recorded as proposals, not applied'));
    } else if (supersedes === 'off') {
      console.log(chalk.dim('  compaction.supersedes is "off": no entry will be hidden and no proposal recorded'));
    }

    const tally: BackfillTally = {
      compacted: 0,
      triageSkipped: 0,
      alreadyDone: 0,
      supersedesApplied: 0,
      supersedesProposed: 0,
      failures: 0,
      contentFaults: 0,
    };
    let processed = 0;
    let consecutiveFailures = 0;
    let stopReason: string | null = null;

    for (const entry of plan.entries) {
      const result = await callDaemon<RunOneResult>(
        'Compaction backfill',
        'compaction_run_one',
        {
          cortex,
          id: entry.id,
          apply_supersedes: applySupersedes,
          ...(processed === 0 && plan.other_authors > 0 ? { announce_others: plan.other_authors } : {}),
        },
        BACKFILL_CALL_TIMEOUT_MS,
      );
      if (result === null) {
        // callDaemon already reported why (daemon gone, call timed out).
        stopReason = 'the daemon call failed';
        break;
      }
      processed += 1;

      if (result.result === 'failed') {
        if (result.failure === 'content') {
          tally.contentFaults += 1;
          consecutiveFailures = 0;
        } else {
          tally.failures += 1;
          consecutiveFailures += 1;
          if (result.failure === 'outage') {
            stopReason = `the compaction provider is unreachable (${result.message})`;
            break;
          }
          if (result.failure === 'config') {
            stopReason = `compaction cannot run on this machine (${result.message})`;
            break;
          }
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            stopReason = `${MAX_CONSECUTIVE_FAILURES} entries in a row failed (last: ${result.message})`;
            break;
          }
        }
      } else {
        consecutiveFailures = 0;
        if (result.result === 'compacted') {
          tally.compacted += 1;
          tally.supersedesApplied += result.supersedesApplied;
          tally.supersedesProposed += result.supersedesProposed;
        } else if (result.result === 'disabled') {
          stopReason = 'compaction was disabled on this machine during the run';
          break;
        } else if (result.result === 'triage-skipped' || result.result === 'no-candidates') {
          tally.triageSkipped += 1;
        } else {
          // already-compacted, not-found, busy (the queue has it): nothing to do here.
          tally.alreadyDone += 1;
        }
      }

      if (processed % PROGRESS_EVERY === 0 && processed < selected) {
        console.log(chalk.dim(`  ${processed}/${selected} — ${tally.compacted} compacted, ${tally.triageSkipped} needed none, ${tally.failures + tally.contentFaults} failed`));
      }
    }

    const mark = stopReason === null && tally.failures === 0 ? chalk.green('✓') : chalk.yellow('!');
    console.log(`${mark} ${badge} backfill ${stopReason === null ? 'finished' : 'stopped'}: ${processed} of ${selected} entries processed`);
    console.log(`  compacted:                ${tally.compacted}`);
    console.log(`  triage-skipped (no call): ${tally.triageSkipped}`);
    if (supersedes === 'off') {
      console.log('  supersessions:            off (compaction.supersedes); nothing hidden');
    } else {
      console.log(`  supersessions proposed:   ${tally.supersedesApplied + tally.supersedesProposed}`);
      console.log(`  supersessions applied:    ${tally.supersedesApplied}`);
    }
    console.log(`  failures:                 ${tally.failures + tally.contentFaults}` +
      (tally.contentFaults > 0 ? chalk.dim(` (${tally.contentFaults} unusable responses, now permanently skipped)`) : ''));
    if (tally.alreadyDone > 0) {
      console.log(chalk.dim(`  ${tally.alreadyDone} already compacted, gone, or in the daemon's own queue`));
    }
    if (tally.supersedesProposed > 0) {
      console.log(chalk.dim('  review the proposals: think supersession list --proposed'));
    }
    if (stopReason !== null) {
      console.log(chalk.yellow(`  stopped because ${stopReason}`));
      console.log(chalk.dim('  entries not reached, and entries that failed for a provider reason, stay eligible: run the same command again'));
    } else if (plan.total_matching - selected - plan.not_indexed > 0) {
      console.log(chalk.dim(`  ${plan.total_matching - selected - plan.not_indexed} more match; run again, or raise --limit`));
    }
    if (stopReason !== null || tally.failures > 0) process.exitCode = 1;
  });

export const compactionCommand = new Command('compaction')
  .description('Compact entries by hand: retry and backfill');

compactionCommand.addCommand(retrySubcommand);
compactionCommand.addCommand(backfillSubcommand);

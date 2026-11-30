/**
 * `think compaction` — manage what write-time compaction left undone
 * (think-cli#120, #121).
 *
 *   think compaction retry     — re-queue entries compaction gave up on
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
  CompactionFilterError,
  RETRY_REASONS,
  parseDateBound,
  parseLimit,
  parseRetryReason,
} from '../lib/compaction-filters.js';
import { connectDaemon, DaemonUnavailableError } from '../lib/daemon-client.js';
import { RETRY_MAX_LIMIT, type CompactionRetryResult } from '../daemon/compaction/handlers.js';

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
  unrecorded         skipped by think before 3.5.0, which did not store why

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
      if (err instanceof CompactionFilterError) {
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
  });

export const compactionCommand = new Command('compaction')
  .description('Retry and backfill write-time compaction');

compactionCommand.addCommand(retrySubcommand);

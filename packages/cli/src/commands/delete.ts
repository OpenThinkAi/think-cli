/**
 * `think delete` — soft-delete entries from the ACTIVE cortex (issue #84).
 *
 * Routes through the daemon `delete` RPC, which tombstones the entry in the
 * cortex index (the same store `recall` reads) AND appends a tombstone line to
 * L1 so the deletion propagates to peers of a shared cortex and survives
 * `think reindex`.
 *
 * Pre-#84 this command targeted an `entries` table in the legacy local
 * `think.db` — a table that does not exist in cortex index DBs — so deleting a
 * synced entry silently no-oped (and `--match` printed a ✓ for 0 deletions).
 * The legacy path is retained ONLY for installs with no cortex configured.
 *
 * Exit code: 1 when nothing was deleted, so scripts and agents can
 * distinguish a no-op from a successful retraction.
 *
 * Bulk runs (think-cli#128). `--author`, `--since`, `--until` and `--source`
 * select many entries at once, optionally narrowed by `--match`. Such a run
 * always shows what it selected first, needs `--yes` or an interactive
 * confirmation before it hides anything, writes the whole run to the cortex
 * as one batch, and prints the batch id that `--restore` undoes it by.
 * `--dry-run` stops after the preview. A bulk run that matches nothing exits
 * 0: an empty selection is an answer, not a failure.
 */

import readline from 'node:readline/promises';
import { Command } from 'commander';
import chalk from 'chalk';
import { getConfig } from '../lib/config.js';
import { connectDaemon, DaemonUnavailableError } from '../lib/daemon-client.js';
import { isBatchId, type DeleteBatchSummary } from '../lib/delete-batches.js';
import { BULK_DELETE_MAX, hasBulkSelector, parseBulkSelectors } from '../lib/delete-selectors.js';
import { EntryFilterError } from '../lib/entry-filters.js';
import { stripControls } from '../lib/sanitize.js';
import type { BulkDeleteResult, RestoreResult } from '../daemon/delete-bulk-handler.js';

interface DeleteRpcResult {
  deleted: number;
  entries: { id: string; content: string }[];
}

function snippet(content: string): string {
  const oneLine = content.replace(/\s+/g, ' ').trim();
  return oneLine.length > 72 ? `${oneLine.slice(0, 72)}…` : oneLine;
}

interface DeleteFlags {
  id?: string;
  match?: string;
  last?: boolean;
  force?: boolean;
  author?: string;
  since?: string;
  until?: string;
  source?: string;
  limit?: string;
  dryRun?: boolean;
  yes?: boolean;
  restore?: string;
  batches?: boolean;
}

/** Call one daemon RPC. Prints the failure and returns null when it cannot. */
async function callDaemon<T>(cortex: string, method: string, params: Record<string, unknown>): Promise<T | null> {
  try {
    const client = await connectDaemon();
    try {
      return (await client.call(method, { cortex, ...params })) as T;
    } finally {
      try { client.close(); } catch { /* best-effort */ }
    }
  } catch (err) {
    if (err instanceof DaemonUnavailableError) {
      console.error(chalk.red(
        `Delete error: the daemon is required to delete from cortex '${cortex}' ` +
        `(the change must be queued for sync). Start it with: think daemon start`,
      ));
    } else {
      console.error(chalk.red(`Delete error: ${err instanceof Error ? err.message : String(err)}`));
    }
    process.exitCode = 1;
    return null;
  }
}

/** Text from a shared cortex, safe to print: no control characters, one line, bounded. */
function shown(text: string, max = 72): string {
  const oneLine = stripControls(text.replace(/\s+/g, ' ')).trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function printPlan(plan: BulkDeleteResult): void {
  const badge = chalk.cyan(`[${plan.cortex}]`);
  const taking = plan.selected < plan.total_matching
    ? `; this run takes the oldest ${plan.selected} (limit ${plan.limit})`
    : '';
  const noun = plan.total_matching === 1 ? 'memory matches' : 'memories match';
  console.log(`${badge} ${plan.total_matching} live ${noun} ${shown(plan.selector, 200)}${taking}`);
  if (plan.selected === 0) return;
  if (plan.selected === plan.live_total) {
    console.log(chalk.yellow(`  that is every live memory in this cortex (${plan.live_total})`));
  } else {
    console.log(chalk.dim(`  of ${plan.live_total} live memories in this cortex`));
  }
  console.log(chalk.dim(`  ${(plan.from ?? '').slice(0, 10)} to ${(plan.to ?? '').slice(0, 10)}`));
  const authors = plan.by_author.slice(0, 8).map((a) => `${shown(a.author, 40)} ${a.count}`).join(', ');
  const moreAuthors = plan.by_author.length > 8 ? `, and ${plan.by_author.length - 8} more` : '';
  console.log(chalk.dim(`  by author: ${authors}${moreAuthors}`));
  console.log(chalk.dim(`  by month:  ${plan.by_month.map((m) => `${shown(m.month, 7)} ${m.count}`).join(', ')}`));
  console.log(chalk.dim('  sample:'));
  for (const e of plan.sample) {
    console.log(chalk.dim(`    ${e.ts.slice(0, 10)}  ${shown(e.author, 20)}  ${shown(e.id, 40)}  ${shown(e.content, 60)}`));
  }
}

/** Ask on a terminal; without one, and without `--yes`, a bulk delete does not proceed. */
async function confirmBulk(plan: BulkDeleteResult, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(chalk.red(
      'think delete: not confirmed. A bulk delete hides entries on every peer; ' +
      'pass --yes to proceed without a prompt, or --dry-run to only preview.',
    ));
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`Hide these ${plan.selected} entries on every peer of '${plan.cortex}'? [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function runBulk(cortex: string, opts: DeleteFlags): Promise<void> {
  const raw = {
    author: opts.author,
    since: opts.since,
    until: opts.until,
    source: opts.source,
    match: opts.match,
    limit: opts.limit,
  };
  try {
    parseBulkSelectors(raw);
  } catch (err) {
    if (err instanceof EntryFilterError) {
      console.error(chalk.red(`think delete: ${err.message}`));
      process.exitCode = 1;
      return;
    }
    throw err;
  }
  const params = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined));

  const plan = await callDaemon<BulkDeleteResult>(cortex, 'delete_bulk', { ...params, dry_run: true });
  if (plan === null) return;
  printPlan(plan);
  if (plan.selected === 0) {
    console.log(chalk.dim('  nothing to delete'));
    return;
  }
  if (opts.dryRun) {
    console.log(chalk.dim('  dry run: nothing was deleted'));
    return;
  }
  if (!(await confirmBulk(plan, opts.yes === true))) {
    process.exitCode = 1;
    return;
  }

  // `expect` ties the run to the preview just shown: the daemon refuses if the
  // selection now takes a different number of entries.
  const done = await callDaemon<BulkDeleteResult>(cortex, 'delete_bulk', { ...params, expect: plan.selected });
  if (done === null) return;
  const badge = chalk.cyan(`[${done.cortex}]`);
  console.log(
    `${chalk.green('✓')} ${badge} hid ${done.deleted} ${done.deleted === 1 ? 'entry' : 'entries'} ` +
    `as batch ${done.batch_id} (${done.lines} ${done.lines === 1 ? 'line' : 'lines'} queued for sync)`,
  );
  console.log(chalk.dim(`  undo: think delete --restore ${done.batch_id}`));
  console.log(chalk.dim(
    '  peers on think 3.9.0 or earlier do not apply a batch: they keep showing these entries ' +
    'until they upgrade and run `think reindex`',
  ));
  if (done.total_matching > done.selected) {
    console.log(chalk.dim(`  ${done.total_matching - done.selected} more match; run the same command again`));
  }
}

async function runRestore(cortex: string, batchId: string): Promise<void> {
  if (!isBatchId(batchId)) {
    console.error(chalk.red(
      'think delete: --restore takes a batch id like del-20261130-3f9a2c1b (think delete --batches lists them)',
    ));
    process.exitCode = 1;
    return;
  }
  const r = await callDaemon<RestoreResult>(cortex, 'delete_restore', { batch_id: batchId });
  if (r === null) return;
  const badge = chalk.cyan(`[${r.cortex}]`);
  if (!r.known) {
    console.error(chalk.red(
      `${badge} no delete batch ${batchId} is known on this machine (think delete --batches lists them; pull first with think cortex pull, or run it on the machine that made the batch)`,
    ));
    process.exitCode = 1;
    return;
  }
  if (r.alreadyRestored) {
    console.log(chalk.yellow(`${badge} batch ${batchId} was already restored; nothing changed`));
    return;
  }
  console.log(
    `${chalk.green('✓')} ${badge} restored ${r.restored} of ${r.members} ` +
    `${r.members === 1 ? 'entry' : 'entries'} from batch ${batchId} (queued for sync)`,
  );
  if (r.forgotten > 0) {
    console.log(chalk.dim(`  ${r.forgotten} not restored: erased by \`think forget\`, which nothing undoes`));
  }
  if (r.unchanged > 0) {
    console.log(chalk.dim(`  ${r.unchanged} left as they are: deleted again since the batch, or not on this machine`));
  }
}

async function runBatches(cortex: string): Promise<void> {
  const r = await callDaemon<{ cortex: string; batches: DeleteBatchSummary[] }>(cortex, 'delete_batches', {});
  if (r === null) return;
  const badge = chalk.cyan(`[${r.cortex}]`);
  if (r.batches.length === 0) {
    console.log(`${badge} no bulk deletes are known on this machine`);
    return;
  }
  console.log(`${badge} ${r.batches.length} most recent bulk ${r.batches.length === 1 ? 'delete' : 'deletes'}:`);
  for (const b of r.batches) {
    const state = b.restored_at ? chalk.green(`restored ${b.restored_at.slice(0, 10)}`) : 'in force';
    console.log(
      `  ${b.batch_id}  ${b.deleted_at.slice(0, 16).replace('T', ' ')}  ${String(b.members).padStart(6)} entries  ` +
      `${state}  ${chalk.dim(`by ${shown(b.author ?? 'unknown', 30)}: ${shown(b.selector ?? '', 100)}`)}`,
    );
  }
}

export const deleteCommand = new Command('delete')
  .description('Soft-delete entries (hidden on every peer; `think forget` erases)')
  .option('--id <id>', 'Delete a specific entry by ID')
  .option('--match <pattern>', 'Delete entries whose content contains the pattern')
  .option('--last', 'Delete the most recent entry')
  .option('--force', 'Allow --match to delete more than 20 entries at once')
  .option('--author <name>', 'Bulk: memories written by this author')
  .option('--since <date>', 'Bulk: memories at or after this date (YYYY-MM-DD or ISO)')
  .option('--until <date>', 'Bulk: memories before this time; a bare date includes it')
  .option('--source <prefix>', 'Bulk: memories with a source id starting with this')
  .option('--limit <n>', `Bulk: take at most this many, oldest first (1-${BULK_DELETE_MAX})`)
  .option('--dry-run', 'Bulk: show what would be deleted and change nothing')
  .option('-y, --yes', 'Bulk: delete without asking for confirmation')
  .option('--restore <batch-id>', 'Undo a bulk delete by the batch id it printed')
  .option('--batches', 'List the bulk deletes known on this machine')
  .addHelpText('after', `
Bulk deletes:
  --author, --since, --until and --source select live memories (never retros
  or events) and can be combined with each other and with --match. The run
  shows what it selected, then asks before hiding anything; --yes skips the
  question and --dry-run stops after the preview. One run hides at most
  ${BULK_DELETE_MAX} entries and is written to the cortex as one batch.

  think delete --author proxy --source github: --until 2026-10-31 --dry-run
  think delete --author proxy --source github: --until 2026-10-31 --yes
  think delete --batches
  think delete --restore del-20261130-3f9a2c1b

  --restore makes a batch's entries visible again on every peer. It cannot
  bring back an entry erased with \`think forget\`. Peers on think 3.9.0 or
  earlier do not apply a batch or a restore until they upgrade and run
  \`think reindex\`.
`)
  .action(async function (this: Command, opts: DeleteFlags) {
    const globalOpts = this.optsWithGlobals() as { cortex?: string };
    const config = getConfig();
    const cortex = globalOpts.cortex ?? config.cortex?.active;

    const bulk = hasBulkSelector(opts);
    const modes = [bulk, opts.restore !== undefined, opts.batches === true].filter(Boolean).length;
    const single = opts.id !== undefined || opts.last === true;
    if (modes > 1 || (modes === 1 && single) || (!bulk && modes === 1 && opts.match !== undefined)) {
      console.log(
        'Use one of: --id / --match / --last, the bulk selectors, --restore, or --batches. See think delete --help',
      );
      process.exitCode = 1;
      return;
    }
    if (modes === 1) {
      // --restore and --batches take no other flag. Checked BEFORE dispatch:
      // `--restore <id> --dry-run` must not perform the restore it looks like
      // it is previewing.
      if (!bulk && (opts.dryRun || opts.yes || opts.limit !== undefined || opts.force)) {
        console.log(
          `--dry-run, --yes, --limit and --force do not apply to ${opts.batches ? '--batches' : '--restore'}: ` +
          'nothing was done. A restore has no preview; think delete --batches shows what a batch holds.',
        );
        process.exitCode = 1;
        return;
      }
      // A bulk run is bounded by --limit and confirmed with --yes; --force is the single-entry --match override.
      if (bulk && opts.force) {
        console.log('--force does not apply to a bulk delete: use --limit and --yes. Nothing was done.');
        process.exitCode = 1;
        return;
      }
      if (!cortex) {
        console.error(chalk.red('think delete: no active cortex. Set one with: think cortex switch <name>'));
        process.exitCode = 1;
        return;
      }
      if (opts.batches) await runBatches(cortex);
      else if (opts.restore !== undefined) await runRestore(cortex, opts.restore);
      else await runBulk(cortex, opts);
      return;
    }
    if (opts.dryRun || opts.yes || opts.limit !== undefined) {
      console.log('--dry-run, --yes and --limit apply to a bulk delete: add --author, --since, --until or --source.');
      process.exitCode = 1;
      return;
    }

    const selectors = [opts.id, opts.match, opts.last].filter(Boolean).length;
    if (selectors !== 1) {
      console.log('Specify exactly one of --id, --match, or --last. See think delete --help');
      process.exitCode = 1;
      return;
    }

    if (!cortex) {
      // Legacy install with no cortex configured: fall back to the local
      // think.db `entries` store this command historically targeted.
      await legacyLocalDelete(opts);
      return;
    }

    let result: DeleteRpcResult;
    try {
      const client = await connectDaemon();
      try {
        result = await client.call('delete', {
          cortex,
          ...(opts.id ? { id: opts.id } : {}),
          ...(opts.match ? { match: opts.match } : {}),
          ...(opts.last ? { last: true } : {}),
          ...(opts.force ? { force: true } : {}),
        }) as DeleteRpcResult;
      } finally {
        try { client.close(); } catch { /* best-effort */ }
      }
    } catch (err) {
      if (err instanceof DaemonUnavailableError) {
        console.error(chalk.red(
          `Delete error: the daemon is required to delete from cortex '${cortex}' ` +
          `(the tombstone must be queued for sync). Start it with: think daemon start`,
        ));
      } else {
        console.error(chalk.red(`Delete error: ${err instanceof Error ? err.message : String(err)}`));
      }
      process.exitCode = 1;
      return;
    }

    const badge = chalk.cyan(`[${cortex}]`);
    if (result.deleted === 0) {
      const what = opts.id
        ? `no live entry with id ${opts.id}`
        : opts.match
          ? `no live entries matching "${opts.match}"`
          : 'no live entries';
      console.log(chalk.yellow(`${badge} ${what} — nothing deleted`));
      process.exitCode = 1;
      return;
    }

    console.log(`${chalk.green('✓')} ${badge} deleted ${result.deleted} ${result.deleted === 1 ? 'entry' : 'entries'} (tombstone queued for sync)`);
    for (const entry of result.entries) {
      console.log(chalk.dim(`  ${entry.id}  ${snippet(entry.content)}`));
    }
  });

/**
 * Pre-cortex behavior for installs where no cortex is configured. Kept intact
 * apart from the #84 reporting fix: a zero-delete is no longer presented as
 * success.
 */
async function legacyLocalDelete(opts: { id?: string; match?: string; last?: boolean }): Promise<void> {
  const { getEntries, deleteEntry, deleteEntriesByContent } = await import('../db/queries.js');
  const { closeDb } = await import('../db/client.js');

  try {
    if (opts.id) {
      if (deleteEntry(opts.id)) {
        console.log(chalk.green('✓') + ' Entry deleted');
      } else {
        console.log(chalk.yellow('No matching entry found'));
        process.exitCode = 1;
      }
    } else if (opts.match) {
      const count = deleteEntriesByContent(opts.match);
      if (count > 0) {
        console.log(chalk.green('✓') + ` Deleted ${count} entry(ies) matching "${opts.match}"`);
      } else {
        console.log(chalk.yellow(`No entries matching "${opts.match}" — nothing deleted`));
        process.exitCode = 1;
      }
    } else {
      const entries = getEntries({ limit: 1 });
      if (entries.length === 0) {
        console.log(chalk.yellow('No entries to delete'));
        process.exitCode = 1;
      } else {
        deleteEntry(entries[0].id);
        console.log(chalk.green('✓') + ` Deleted: ${entries[0].content}`);
      }
    }
    closeDb();
  } catch (err) {
    console.error(chalk.red(`Delete error: ${err instanceof Error ? err.message : String(err)}`));
    closeDb();
    process.exitCode = 1;
  }
}

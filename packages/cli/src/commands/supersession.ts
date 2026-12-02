/**
 * `think supersession` — inspect and revert supersession links (issue #87).
 *
 * Supersession hides an entry from active recall. When the link is wrong
 * (curation superseded an entry with an unrelated one), the record silently
 * vanishes with no CLI-level way to discover or undo it. These subcommands
 * close that gap:
 *
 *   think supersession show <id>    — why is this entry hidden? what did it
 *                                     supersede? what superseded it?
 *   think supersession revert <id>  — clear the supersession, restoring the
 *                                     entry to active recall.
 *
 * And for supersessions a `think compaction backfill --no-apply-supersedes`
 * run proposed without applying (think-cli#121):
 *
 *   think supersession list --proposed       — what is waiting for review
 *   think supersession apply <id> | --all    — hide the entry, as the
 *                                              compaction would have
 *   think supersession discard <id> | --all  — drop the proposal
 *
 * A proposal names a target entry and the compacted entry that would replace
 * it. Proposals are local review state in `supersession_proposals`, like the
 * supersession columns themselves.
 *
 * Supersession state (`superseded_at`/`superseded_by`) is per-peer LOCAL
 * index state — it is not synced through L1 and is derived independently by
 * each peer's curation. A revert therefore fully restores the entry on this
 * machine; other peers whose curation made the same link revert theirs
 * independently.
 *
 * Command shape: a noun-anchored subcommand group, following the established
 * management-surface pattern in this CLI (`think cortex status`,
 * `think daemon start`, `think mcp install`, `think hook install`). Flat
 * verb-first commands are for the everyday write/read verbs (`sync`,
 * `recall`, `retro`); grouped nouns are for management surfaces like this one.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { getConfig } from '../lib/config.js';
import { getCortexDb, closeCortexDb } from '../db/engrams.js';
import { sanitizeName } from '../lib/paths.js';

interface EntryRow {
  id: string;
  ts: string;
  kind: string | null;
  content: string;
  deleted_at: string | null;
  superseded_by: string | null;
  superseded_at: string | null;
}

function snippet(content: string, max = 100): string {
  const oneLine = content.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function resolveCortex(cmd: Command): string | null {
  const globalOpts = cmd.optsWithGlobals() as { cortex?: string };
  return globalOpts.cortex ?? getConfig().cortex?.active ?? null;
}

const showSubcommand = new Command('show')
  .description('Show the supersession state of an entry: what hid it, and what it hid')
  .argument('<id>', 'Entry id')
  .action(function (this: Command, id: string) {
    const cortex = resolveCortex(this);
    if (!cortex) {
      console.error(chalk.red('No active cortex configured (and no -C given).'));
      process.exitCode = 1;
      return;
    }
    const safeCortex = sanitizeName(cortex);
    const db = getCortexDb(safeCortex);
    try {
      const row = db.prepare(
        `SELECT id, ts, kind, content, deleted_at, superseded_by, superseded_at
         FROM memories WHERE id = ?`,
      ).get(id) as EntryRow | undefined;

      if (!row) {
        console.error(chalk.yellow(`[${safeCortex}] no entry with id ${id}`));
        process.exitCode = 1;
        return;
      }

      const state = row.deleted_at
        ? chalk.red(`deleted ${row.deleted_at}`)
        : row.superseded_at
          ? chalk.yellow(`superseded ${row.superseded_at}`)
          : chalk.green('active');
      console.log(`${chalk.cyan(`[${safeCortex}]`)} ${row.id}  ${chalk.gray(row.ts.slice(0, 10))}  [${row.kind ?? 'memory'}]  ${state}`);
      console.log(`  ${snippet(row.content)}`);

      if (row.superseded_by) {
        const by = db.prepare('SELECT id, ts, content FROM memories WHERE id = ?')
          .get(row.superseded_by) as { id: string; ts: string; content: string } | undefined;
        console.log(chalk.yellow('  superseded by:'));
        if (by) {
          console.log(`    ${by.id}  ${chalk.gray(by.ts.slice(0, 10))}`);
          console.log(`    ${snippet(by.content)}`);
        } else {
          console.log(`    ${row.superseded_by} ${chalk.dim('(entry not found in this index)')}`);
        }
        console.log(chalk.dim(`  restore with: think supersession revert ${row.id}`));
      }

      const supersedes = db.prepare(
        'SELECT id, ts, content FROM memories WHERE superseded_by = ? ORDER BY ts ASC',
      ).all(row.id) as { id: string; ts: string; content: string }[];
      if (supersedes.length > 0) {
        console.log(chalk.dim(`  supersedes ${supersedes.length} entr${supersedes.length === 1 ? 'y' : 'ies'}:`));
        for (const s of supersedes) {
          console.log(`    ${s.id}  ${chalk.gray(s.ts.slice(0, 10))}  ${chalk.dim(snippet(s.content, 70))}`);
        }
      }
    } finally {
      closeCortexDb(safeCortex);
    }
  });

interface ProposalRow {
  target_id: string;
  superseded_by: string;
  raw_id: string;
  proposed_at: string;
}

function listProposals(db: ReturnType<typeof getCortexDb>, safeCortex: string, limit: number): void {
  const total = (db.prepare('SELECT COUNT(*) AS n FROM supersession_proposals').get() as { n: number }).n;
  if (total === 0) {
    console.log(`${chalk.cyan(`[${safeCortex}]`)} no proposed supersessions`);
    return;
  }
  const rows = db.prepare(
    'SELECT target_id, superseded_by, raw_id, proposed_at FROM supersession_proposals ORDER BY proposed_at DESC, target_id ASC LIMIT ?',
  ).all(limit) as unknown as ProposalRow[];
  const contentOf = db.prepare('SELECT ts, content FROM memories WHERE id = ?');

  console.log(`${chalk.cyan(`[${safeCortex}]`)} ${total} proposed supersession${total === 1 ? '' : 's'}${total > rows.length ? ` (showing ${rows.length})` : ''}`);
  for (const row of rows) {
    const target = contentOf.get(row.target_id) as { ts: string; content: string } | undefined;
    const by = contentOf.get(row.superseded_by) as { ts: string; content: string } | undefined;
    console.log(`  ${row.target_id}  ${chalk.gray((target?.ts ?? row.proposed_at).slice(0, 10))}  ${chalk.dim('would be hidden')}`);
    console.log(`    ${chalk.dim(target ? snippet(target.content, 90) : '(entry not found in this index)')}`);
    console.log(`    ${chalk.dim(`by ${row.superseded_by}:`)} ${chalk.dim(by ? snippet(by.content, 80) : '(entry not found in this index)')}`);
  }
  console.log(chalk.dim('  hide: think supersession apply <id> | --all   drop: think supersession discard <id> | --all'));
}

const listSubcommand = new Command('list')
  .description('List superseded (hidden) entries in the active cortex, most recent first')
  .option('--limit <n>', 'Maximum entries to show', '20')
  .option('--proposed', 'List leftover proposed supersessions (nothing creates new ones since think 4.0)')
  .action(function (this: Command, opts: { limit: string; proposed?: boolean }) {
    const cortex = resolveCortex(this);
    if (!cortex) {
      console.error(chalk.red('No active cortex configured (and no -C given).'));
      process.exitCode = 1;
      return;
    }
    const limit = Number.parseInt(opts.limit, 10);
    if (!Number.isInteger(limit) || limit <= 0) {
      console.error(chalk.red(`--limit must be a positive integer, got "${opts.limit}"`));
      process.exitCode = 1;
      return;
    }
    const safeCortex = sanitizeName(cortex);
    const db = getCortexDb(safeCortex);
    try {
      if (opts.proposed === true) {
        listProposals(db, safeCortex, limit);
        return;
      }
      const total = (db.prepare(
        'SELECT COUNT(*) AS n FROM memories WHERE superseded_at IS NOT NULL AND deleted_at IS NULL',
      ).get() as { n: number }).n;
      const rows = db.prepare(
        `SELECT id, ts, kind, content, superseded_by, superseded_at FROM memories
         WHERE superseded_at IS NOT NULL AND deleted_at IS NULL
         ORDER BY superseded_at DESC LIMIT ?`,
      ).all(limit) as unknown as EntryRow[];

      if (total === 0) {
        console.log(`${chalk.cyan(`[${safeCortex}]`)} no superseded entries`);
        return;
      }

      console.log(`${chalk.cyan(`[${safeCortex}]`)} ${total} superseded entr${total === 1 ? 'y' : 'ies'}${total > rows.length ? ` (showing ${rows.length})` : ''}`);
      for (const row of rows) {
        console.log(
          `  ${row.id}  ${chalk.gray((row.superseded_at ?? row.ts).slice(0, 10))}  [${row.kind ?? 'memory'}]  ` +
          chalk.dim(`by ${row.superseded_by ?? 'unknown'}`),
        );
        console.log(`    ${chalk.dim(snippet(row.content, 90))}`);
      }
      console.log(chalk.dim('  inspect: think supersession show <id>   restore: think supersession revert <id>'));
    } finally {
      closeCortexDb(safeCortex);
    }
  });

const revertSubcommand = new Command('revert')
  .description('Clear a supersession link, restoring the entry to active recall on this machine')
  .argument('<id>', 'Entry id to restore')
  .action(function (this: Command, id: string) {
    const cortex = resolveCortex(this);
    if (!cortex) {
      console.error(chalk.red('No active cortex configured (and no -C given).'));
      process.exitCode = 1;
      return;
    }
    const safeCortex = sanitizeName(cortex);
    const db = getCortexDb(safeCortex);
    try {
      const row = db.prepare(
        'SELECT id, superseded_by, superseded_at FROM memories WHERE id = ?',
      ).get(id) as Pick<EntryRow, 'id' | 'superseded_by' | 'superseded_at'> | undefined;

      if (!row) {
        console.error(chalk.yellow(`[${safeCortex}] no entry with id ${id}`));
        process.exitCode = 1;
        return;
      }
      if (!row.superseded_at) {
        console.error(chalk.yellow(`[${safeCortex}] entry ${id} is not superseded — nothing to revert`));
        process.exitCode = 1;
        return;
      }

      db.prepare(
        'UPDATE memories SET superseded_at = NULL, superseded_by = NULL WHERE id = ?',
      ).run(id);
      console.log(
        `${chalk.green('✓')} ${chalk.cyan(`[${safeCortex}]`)} reverted supersession of ${id} ` +
        `(was superseded by ${row.superseded_by ?? 'unknown'}) — entry is active again on this machine`,
      );
    } finally {
      closeCortexDb(safeCortex);
    }
  });

/**
 * Shared body of `apply` and `discard`: resolve the proposals named by
 * `<id>` (a target entry id) or `--all`, then act on each.
 */
function resolveProposals(
  cmd: Command,
  verb: 'apply' | 'discard',
  id: string | undefined,
  all: boolean,
  act: (db: ReturnType<typeof getCortexDb>, rows: ProposalRow[], safeCortex: string) => void,
): void {
  const cortex = resolveCortex(cmd);
  if (!cortex) {
    console.error(chalk.red('No active cortex configured (and no -C given).'));
    process.exitCode = 1;
    return;
  }
  if ((id === undefined) === !all) {
    console.error(chalk.red(`supersession ${verb}: give exactly one of: an entry id, or --all`));
    process.exitCode = 1;
    return;
  }
  const safeCortex = sanitizeName(cortex);
  const db = getCortexDb(safeCortex);
  try {
    const rows = (all
      ? db.prepare('SELECT target_id, superseded_by, raw_id, proposed_at FROM supersession_proposals ORDER BY proposed_at ASC').all()
      : db.prepare('SELECT target_id, superseded_by, raw_id, proposed_at FROM supersession_proposals WHERE target_id = ? ORDER BY proposed_at ASC').all(id as string)
    ) as unknown as ProposalRow[];
    if (rows.length === 0) {
      console.error(chalk.yellow(
        all ? `[${safeCortex}] no proposed supersessions` : `[${safeCortex}] no proposed supersession for entry ${id}`,
      ));
      process.exitCode = 1;
      return;
    }
    act(db, rows, safeCortex);
  } finally {
    closeCortexDb(safeCortex);
  }
}

const applySubcommand = new Command('apply')
  .description('Apply proposed supersessions: hide the entries on this machine')
  .argument('[id]', 'Id of the entry a proposal would hide')
  .option('--all', 'Apply every proposed supersession')
  .action(function (this: Command, id: string | undefined, opts: { all?: boolean }) {
    resolveProposals(this, 'apply', id, opts.all === true, (db, rows, safeCortex) => {
      const now = new Date().toISOString();
      const exists = db.prepare('SELECT 1 FROM memories WHERE id = ? AND deleted_at IS NULL');
      const hide = db.prepare(
        'UPDATE memories SET superseded_at = ?, superseded_by = ? WHERE id = ? AND superseded_at IS NULL AND deleted_at IS NULL',
      );
      const drop = db.prepare('DELETE FROM supersession_proposals WHERE target_id = ? AND superseded_by = ?');
      let applied = 0;
      let stale = 0;
      db.exec('BEGIN');
      try {
        for (const row of rows) {
          // Hide only when the replacing entry still exists here; a proposal
          // whose compacted entry was deleted or forgotten has nothing to
          // point at and is dropped without hiding anything.
          if (exists.get(row.superseded_by) !== undefined && Number(hide.run(now, row.superseded_by, row.target_id).changes) > 0) {
            applied += 1;
          } else {
            stale += 1;
          }
          drop.run(row.target_id, row.superseded_by);
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      console.log(
        `${chalk.green('✓')} ${chalk.cyan(`[${safeCortex}]`)} applied ${applied} proposed supersession${applied === 1 ? '' : 's'} ` +
        `— ${applied === 1 ? 'that entry is' : 'those entries are'} hidden from recall on this machine`,
      );
      if (stale > 0) {
        console.log(chalk.dim(`  ${stale} dropped without effect (already superseded, deleted, or the replacing entry is gone)`));
      }
      console.log(chalk.dim('  undo one with: think supersession revert <id>'));
    });
  });

const discardSubcommand = new Command('discard')
  .description('Discard proposed supersessions without hiding anything')
  .argument('[id]', 'Id of the entry a proposal would hide')
  .option('--all', 'Discard every proposed supersession')
  .action(function (this: Command, id: string | undefined, opts: { all?: boolean }) {
    resolveProposals(this, 'discard', id, opts.all === true, (db, rows, safeCortex) => {
      const drop = db.prepare('DELETE FROM supersession_proposals WHERE target_id = ? AND superseded_by = ?');
      for (const row of rows) drop.run(row.target_id, row.superseded_by);
      console.log(
        `${chalk.green('✓')} ${chalk.cyan(`[${safeCortex}]`)} discarded ${rows.length} proposed supersession${rows.length === 1 ? '' : 's'} — nothing was hidden`,
      );
    });
  });

export const supersessionCommand = new Command('supersession')
  .description('Inspect and revert supersession links (hidden entries can be restored)')
  .addCommand(listSubcommand)
  .addCommand(showSubcommand)
  .addCommand(revertSubcommand)
  .addCommand(applySubcommand)
  .addCommand(discardSubcommand);

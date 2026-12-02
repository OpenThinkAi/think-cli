import { Command } from 'commander';

/**
 * think-3 (AGT-1325): AGT-1303 deleted `curate`, `monitor`, `curator`,
 * `migrate-data`, `log` and `cortex auto-curate`/`auto-sync` outright, so
 * typing one after upgrading fell through to commander's generic "unknown
 * command … (Did you mean …?)" — no hint the command was removed or what
 * replaced it, unlike the removed *flags* (AGT-1297/1303), which already got
 * our own one-line pointer. This module re-registers each name as a HIDDEN
 * command (excluded from `--help`, the generated command table, and the
 * vocabulary lint's scanned surfaces — see `program.ts`, same treatment as
 * `refresh-blocks-internal`, AGT-1306) whose only job is to print the
 * pointer and exit non-zero. There is no functionality behind any of these
 * names — the tier (or, for `migrate-data`/`curator`, the feature) they
 * belonged to is gone.
 *
 * `.allowUnknownOption()` plus a variadic optional `[args...]` argument
 * mean a muscle-memory invocation carrying the command's old flags or
 * arguments (`think curate --episode foo`, `think curator show`) still
 * reaches the pointer instead of tripping commander's own "unknown option"
 * or "too many arguments" error first — the whole point is that the
 * pointer is what the user sees, not a different generic error.
 */
function removedCommand(name: string, message: string): Command {
  return new Command(name)
    .allowUnknownOption()
    .allowExcessArguments()
    .argument('[args...]')
    .action(() => {
      process.stderr.write(`error: ${message}\n`);
      process.exitCode = 1;
    });
}

export const curateCommand = removedCommand(
  'curate',
  'think curate has been removed; use `think recall` or `think memory` instead',
);

export const monitorCommand = removedCommand(
  'monitor',
  'think monitor has been removed; use `think recall` or `think memory` instead',
);

export const curatorCommand = removedCommand(
  'curator',
  'think curator has been removed — nothing to run (there is no curator prompt to guide)',
);

export const migrateDataCommand = removedCommand(
  'migrate-data',
  'think migrate-data has been removed; run `think migrate-engrams --dry-run` (or `think doctor --fix`) for the stranded-row rescue',
);

export const logCommand = removedCommand(
  'log',
  'think log has been removed; use `think sync` instead',
);

// Subcommands of `think cortex` — registered hidden on the `cortex` group in
// cortex.ts, the same way `program.ts` hides a top-level command.
export const cortexAutoCurateCommand = removedCommand(
  'auto-curate',
  'think cortex auto-curate has been removed — nothing to run; the daemon handles this now (see `think daemon status`)',
);

export const cortexAutoSyncCommand = removedCommand(
  'auto-sync',
  'think cortex auto-sync has been removed — nothing to run; the daemon handles this now (see `think daemon status`)',
);

// think 4.0 (AGT-2854): compaction is gone — its queue, model call and
// command. Tags (`think tag` / `think about`) replace it.
export const compactionCommand = removedCommand(
  'compaction',
  'think compaction was removed in 4.0; nothing compacts memories any more (use `think tag` and `think about` instead)',
);

// think 4.0 (AGT-2857): nothing hides memories any more, and there are no
// compacted entries left to drill into, so the two commands that inspected
// them are gone.
export const supersessionCommand = removedCommand(
  'supersession',
  'think supersession was removed in 4.0; nothing hides memories any more, so there is nothing to list or revert',
);

export const expandCommand = removedCommand(
  'expand',
  'think expand was removed in 4.0; it only showed compaction links, and compaction is gone (use `think recall` to read a memory)',
);

// think 4.0 (AGT-2863): `think brief` mainly surfaced a repo's retros at task
// start; retros are ordinary memories now, so recall does that job.
export const briefCommand = removedCommand(
  'brief',
  'think brief was removed in 4.0; run `think recall "<repo> <topic>"` (or `think about "<topic>"`) instead',
);

// think 4.0 (AGT-2862): retros are ordinary memories, so recall records no
// retro surfacings and there is nothing left to report.
export const retroUsageCommand = removedCommand(
  'retro-usage',
  'think retro-usage was removed in 4.0; retros are ordinary memories and recall records no retro statistics',
);

// think 4.0 (AGT-2861): retros are ordinary memories now (AGT-2860), so the
// passes that merged, promoted and relegated them, and the move that folded
// per-repo cortices into a home cortex, have nothing left to work on.
export const curateRetrosCommand = removedCommand(
  'curate-retros',
  'think curate-retros was removed in 4.0; retros are ordinary memories now, so there is nothing to curate',
);

export const retroMigrateCommand = removedCommand(
  'retro-migrate',
  'think retro-migrate was removed in 4.0; retros are ordinary memories now, so there is nothing to migrate',
);

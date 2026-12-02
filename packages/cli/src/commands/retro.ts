/**
 * `think retro "<content>"` — AGT-294, retired to a plain memory write in
 * think 4.0 (AGT-2860 / D-32).
 *
 * Retros are retired. The command stays so instructions already in repos keep
 * working: it writes an ordinary memory (daemon sync RPC, kind="memory"),
 * tagged `repo:<context>` with the git repo it runs in (or `--context`), text
 * exactly as written. No length or junk-shape gate, no near-duplicate fold, no
 * model call. When the daemon is unreachable the memory is written to the
 * cortex's L1 outbox instead and indexed on the next daemon start (AGT-1298).
 *
 * Flags:
 *   --cortex <name>     Override active cortex
 *   --topic <topic>     Attach a topic tag (repeatable); passed through to daemon
 *   --context <name>    Set the repo tag when auto-detection is wrong
 *   --force             Accepted and ignored (the gate it bypassed is gone)
 *   --silent            Suppress stdout output, like `think sync` / `think event`
 *                       (the daemon-unreachable note still goes to stderr)
 *
 * v2 `think retro add` and `think retro recall` subcommands are removed
 * per AGT-294 AC #5 (clean break). The v2 retro-curator (`think curate-retros`)
 * may coexist but is not invoked by this path (AC #6).
 *
 * Mirror of the `think sync` pattern in commands/log.ts (AGT-293).
 */

import { Command, Option } from 'commander';
import chalk from 'chalk';
import { connectDaemon, DaemonUnavailableError } from '../lib/daemon-client.js';
import { writeDaemonDownEntry } from '../lib/l1-fallback.js';
import { addWriteOptions, extractWriteOpts } from '../lib/write-options.js';
import { getConfig } from '../lib/config.js';
import { detectWorkingContext, contextTopic, normalizeContext } from '../lib/working-context.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Response shape for the daemon `sync` RPC.
 * Mirrors DaemonSyncResult in commands/log.ts (AGT-293).
 * Kept local to avoid coupling the CLI command layer to the daemon entry point.
 */
interface DaemonSyncResult {
  entry_id: string;
  status: 'stored' | 'queued';
  warnings?: string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Strip ANSI/control characters from a daemon-sourced string before printing.
 * The daemon socket is an IPC boundary — a rogue responder could otherwise
 * inject OSC/CSI sequences into the terminal. Covers both the C0 range
 * (\x00-\x1f, DEL) and the 8-bit C1 range (\x80-\x9f).
 */
function stripControls(s: unknown): string {
  return String(s ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

// Factory returns a fresh Command instance per call. Tests build a new program
// per test and need an unparented retro command (and no option values left over
// from a previous parse); production calls it once via the retroCommand
// singleton below.
export function makeRetroCommand(): Command {
  return addWriteOptions(new Command('retro')
    .description('Write a memory tagged with the repo you are in')
    .argument('<content>', 'The text to record, stored exactly as written'))
    // Kept so older invocations still parse; the gate it bypassed is gone.
    .addOption(new Option('--force', 'No effect (kept for older scripts)').hideHelp())
    .option('--context <name>', 'Repo tag to add (default: the git repo you are in)')
    .option('--silent', 'Suppress output (the daemon-unreachable note still goes to stderr)')
    .addHelpText('after', `
Retros are retired in think 4.0. 'think retro' is kept so instructions already in
repos keep working: it writes an ordinary memory, exactly like 'think sync', and
adds a 'repo:<context>' topic naming the repo it is about. Recall returns it
like any other memory, and so it returns retros stored before 4.0.

The context is auto-detected from the git repo you run the command in (its root
basename). Outside a git repo the memory gets no repo tag. Use '--context <name>'
when auto-detection is wrong. The memory is stored on your home cortex (the
active cortex, or -C <name>).

Text is stored exactly as written. There is no length floor, no near-duplicate
check, and no model call.

Requirements:
  Routes through the think daemon (start it with: think daemon start). With the
  daemon down the memory is still written — to L1, and indexed into recall when
  the daemon next starts.

Examples:
  think retro "tests run after merge, before push — don't push without checks"
  think retro "strategy engine type contracts are undocumented" --context fx-tracker
  think recall "merge checks" --topic repo:think-cli
`)
    .action(async function (this: Command, content: string, opts: { topic: string[]; cortex?: string; context?: string; force?: boolean; silent?: boolean }) {

      // Guard against v2 muscle memory: "think retro add <obs>" or
      // "think retro recall" — the former would silently write "add" as the
      // retro content; the latter would write "recall". Both are silent-corruption
      // footguns. Print a targeted migration message instead.
      if (content === 'add') {
        console.error(chalk.red('think retro: "add" is no longer a subcommand.'));
        console.error(chalk.yellow('  v3 usage: think retro "<your observation>"   (context auto-detected)'));
        console.error(chalk.yellow('  (drop "add" — the content is now the first positional argument)'));
        process.exitCode = 1;
        return;
      }
      if (content === 'recall') {
        console.error(chalk.red('think retro: "recall" is no longer a subcommand.'));
        console.error(chalk.yellow('  To read them, use: think recall "<query>" [--topic repo:<context>]'));
        process.exitCode = 1;
        return;
      }

      const { topics } = extractWriteOpts(opts);
      const config = getConfig();

      // ── Storage cortex (the user's home/team) ────────────────────────────────
      // v3 reverses the old "retros require --cortex and live on a per-context
      // branch" rule. Storage is now the home cortex: the global `-C`/`--cortex`
      // (read from the parent program opts), else the active cortex from config.
      //
      // Note: `--cortex` is both a program-global (`-C`) and a command-local
      // option (from addWriteOptions), but commander routes the long name to the
      // program option in every position, so `this.parent.opts().cortex` is the
      // single source of truth and the command-local copy is never populated.
      // `--cortex`/`-C` therefore means storage only; use `--context` for the
      // repo tag.
      const globalCortex = (this.parent?.opts() as { cortex?: string } | undefined)?.cortex;
      const storageCortex = globalCortex ?? config.cortex?.active;

      if (!storageCortex) {
        console.error(chalk.red('think retro: no home cortex set.'));
        console.error(chalk.red('Set one with: think cortex switch <name>   or pass: think -C <name> retro "..."'));
        process.exitCode = 1;
        return;
      }

      // ── Context tag (what the lesson is about) ────────────────────────────────
      // Precedence: explicit --context  >  the git repo we're in (auto)  >  none
      // (untagged "global" lesson).
      const context: string | null = opts.context
        ? normalizeContext(opts.context)
        : detectWorkingContext();

      // Fold the context into the topics as a reserved 'repo:<context>' tag so it
      // rides the existing topics_json column + recall topic filter (AGT-320).
      const baseTopics = topics ?? [];
      const finalTopics = context ? [...baseTopics, contextTopic(context)] : baseTopics;

      /**
       * Degraded write — the daemon could not be reached (AGT-1298).
       *
       * The memory is enqueued to the cortex's l1_outbox; the daemon drains it
       * into L1 and indexes it into L2 on its next start. Sets a non-zero exit
       * code if the entry cannot be made durable.
       */
      const writeRetroToL1WhileDaemonDown = (connectErr: unknown): void => {
        let written: { id: string; ts: string };
        try {
          written = writeDaemonDownEntry({
            cortex: storageCortex,
            content,
            kind: 'memory',
            topics: finalTopics.length > 0 ? finalTopics : undefined,
          });
        } catch (writeErr: unknown) {
          const msg = writeErr instanceof Error ? writeErr.message : String(writeErr);
          console.error(chalk.red('think retro: daemon unavailable and the L1 write failed.'));
          console.error(chalk.red(`  ${stripControls(msg)}`));
          if (connectErr instanceof DaemonUnavailableError) {
            console.error(chalk.dim(`  (daemon log: ${stripControls(connectErr.logPath)})`));
          }
          process.exitCode = 1;
          return;
        }

        // --silent is honoured here exactly as on the daemon path below, so the
        // degraded path never talks when the live one does not. The
        // daemon-unreachable note is NOT gated: writeDaemonDownEntry already
        // emitted it on stderr unconditionally (think-cli#95 / AGT-1298 AC3).
        if (opts.silent) return;
        const ctxTag = context ? chalk.dim(` (context: ${context})`) : chalk.dim(' (untagged — not in a git repo)');
        const badge = chalk.cyan(`[${storageCortex}]`) + ctxTag;
        const excerpt = content.length > 60 ? content.slice(0, 60) + '…' : content;
        console.log(`${chalk.green('✓')} ${badge} stored memory ${written.id}`);
        console.log(`  ${excerpt}`);
      };

      // Connecting and calling are caught separately on purpose: a daemon we
      // could not REACH degrades to an L1 write (AGT-1298), while a daemon that
      // answered and refused (e.g. an unknown cortex) is a real refusal and is
      // surfaced, not routed around.
      let client: Awaited<ReturnType<typeof connectDaemon>>;
      try {
        client = await connectDaemon();
      } catch (err: unknown) {
        writeRetroToL1WhileDaemonDown(err);
        return;
      }

      try {
        let result: DaemonSyncResult;
        try {
          result = await client.call('sync', {
            cortex: storageCortex,
            content,
            kind: 'memory',
            ...(finalTopics.length > 0 ? { topics: finalTopics } : {}),
          }) as DaemonSyncResult;
        } finally {
          try { client.close(); } catch { /* best-effort */ }
        }

        if (opts.silent) return;

        const safeEntryId = stripControls(result.entry_id);
        const ctxTag = context ? chalk.dim(` (context: ${context})`) : chalk.dim(' (untagged — not in a git repo)');
        const badge = chalk.cyan(`[${storageCortex}]`) + ctxTag;
        const excerpt = content.length > 60 ? content.slice(0, 60) + '…' : content;
        if (result.status === 'queued') {
          console.log(`${chalk.yellow('⏳')} ${badge} queued memory ${safeEntryId}`);
        } else {
          console.log(`${chalk.green('✓')} ${badge} stored memory ${safeEntryId}`);
        }
        console.log(`  ${excerpt}`);

        if (Array.isArray(result.warnings) && result.warnings.length > 0) {
          for (const w of result.warnings) {
            console.log(chalk.dim(`  note: ${stripControls(w)}`));
          }
        }
      } catch (err: unknown) {
        // The daemon answered and refused (or the response was malformed). Not a
        // reachability problem — surfaced, not routed around.
        const msg = err instanceof Error ? err.message : String(err);
        const cleaned = stripControls(msg);
        // Generous cap so git's remediation hint (e.g. "Please commit your
        // changes or stash them…") survives instead of being cut mid-sentence (#69).
        const display = cleaned.length > 1000 ? cleaned.slice(0, 1000) + '…' : cleaned;
        console.error(chalk.red(`think retro: daemon error — ${display}`));
        process.exitCode = 1;
      }
    });
}

export const retroCommand = makeRetroCommand();

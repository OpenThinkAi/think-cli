/**
 * `think tag "<search text>" <id>...` — AGT-2843 (think 4.0, D-4/D-12/D-38).
 *
 * Records which recalled memories had real value: one tag per memory, keyed
 * by the search text the agent passed to `think recall`. Run it with the
 * search text and the ids from a recall response that is still in context,
 * straight away or later once a memory's value is clear. Tag only the
 * memories that had real value, not everything recall returned.
 *
 * Ids may be shortened, as `think recall` prints them. Every id must match
 * exactly one memory; an unknown or ambiguous id fails the whole command and
 * nothing is written. Tags are positive only (D-10) and never leave the
 * machine (D-31). The write goes through the daemon, which holds the
 * embedding model.
 *
 * Exit code: 0 when every memory was tagged, 1 when nothing was.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { connectDaemon, DaemonUnavailableError } from '../lib/daemon-client.js';
import { quoteSearchText } from '../lib/recall-format.js';
import { stripControls } from '../lib/sanitize.js';
import type { TagResult } from '../daemon/tag-handler.js';

/** Text that may come from a peer cortex or the command line, safe to print on one line. */
function shown(text: string, max = 80): string {
  const oneLine = stripControls(text.replace(/\s+/g, ' ')).trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/**
 * What to print when the daemon request itself fails. `connectDaemon` has
 * already tried to start the daemon, so an unavailable daemon points at its
 * log and `think doctor`, not at starting it again.
 */
export function daemonErrorLines(err: unknown): string[] {
  if (err instanceof DaemonUnavailableError) {
    return [
      'think tag: the daemon is required to write tags (it embeds the search text), ' +
        `and it could not be reached or started: ${err.message}`,
      `think tag: see ${err.logPath}, or run: think doctor`,
    ];
  }
  const raw = err instanceof Error ? err.message : String(err);
  const m = /^daemon error \[([^\]]+)\]: ([\s\S]*)$/.exec(raw);
  if (m && m[1] === 'method_not_found') {
    return [
      'think tag: the running daemon is older than this think and cannot write tags. ' +
        'Restart it: think daemon stop, then think daemon start',
    ];
  }
  return [`think tag: ${m ? m[2] : raw}`];
}

/** Render a tag result. Returns the lines for stdout and stderr. */
export function formatTagResult(result: TagResult): { out: string[]; err: string[] } {
  const search = quoteSearchText(result.query);
  if (result.ok) {
    const n = result.tagged.length;
    const out = [`tagged ${n} ${n === 1 ? 'memory' : 'memories'} under ${search}`];
    for (const t of result.tagged) {
      const note = t.updated ? chalk.dim('  (already tagged under this search; time updated)') : '';
      const id = t.given === t.id ? shown(t.id, 40) : `${shown(t.given, 40)} → ${shown(t.id, 40)}`;
      out.push(`  ${chalk.cyan(`[${shown(t.cortex, 40)}]`)} ${id}${note}`);
    }
    return { out, err: [] };
  }
  const err: string[] = [];
  for (const id of result.invalid) {
    err.push(`think tag: '${shown(id, 40)}' is not a memory id (ids are made of letters, digits and dashes)`);
  }
  for (const id of result.unknown) {
    err.push(`think tag: no memory has the id '${shown(id, 40)}'`);
  }
  for (const a of result.ambiguous) {
    err.push(`think tag: '${shown(a.given, 40)}' matches more than one memory; give more of the id:`);
    for (const m of a.matches) err.push(`  [${shown(m.cortex, 40)}] ${shown(m.id, 40)}`);
    if (a.more) err.push('  …and more');
  }
  err.push('think tag: nothing was tagged.');
  return { out: [], err };
}

export const tagCommand = new Command('tag')
  .description('Record which recalled memories had real value, under the search that found them')
  .argument('<search-text>', 'the search text exactly as passed to think recall')
  .argument('<ids...>', 'ids of the memories that had real value (shortened ids from think recall work)')
  .addHelpText('after', `
Tag only the memories that had real value, not everything recall returned.
Run it any time while the recall response is still in context: straight
away, or later once a memory's value is clear. Tagging a memory again
under the identical search text updates that tag's time.

Every id must match exactly one memory. An unknown id, or a shortened id
that matches several memories, fails the whole command and nothing is
written. Each tag is stored in the index of the cortex that holds the
memory, and tags never leave this machine.

Example:
  think tag "auth token rotation" 019a3f2c 019a41d7`)
  .action(async (searchText: string, ids: string[]) => {
    if (searchText.trim().length === 0) {
      console.error(chalk.red('think tag: the search text is empty; pass the text you gave think recall.'));
      process.exitCode = 1;
      return;
    }

    let result: TagResult;
    try {
      const client = await connectDaemon();
      try {
        result = (await client.call('tag', { query: searchText, ids })) as TagResult;
      } finally {
        try { client.close(); } catch { /* best-effort */ }
      }
    } catch (err) {
      for (const line of daemonErrorLines(err)) console.error(chalk.red(line));
      console.error(chalk.red('think tag: nothing was tagged.'));
      process.exitCode = 1;
      return;
    }

    const { out, err } = formatTagResult(result);
    for (const line of out) console.log(line);
    for (const line of err) console.error(chalk.red(line));
    if (!result.ok) process.exitCode = 1;
  });

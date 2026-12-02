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
 * `--source backfill` (AGT-2866, D-35) marks the tags as written by the
 * one-off pass over past session transcripts rather than by an agent in a
 * live session, so they can be told apart and removed on their own
 * (`think untag --all --source backfill`). A backfill write never changes a
 * live tag. The procedure is docs/backfill-tagging.md.
 *
 * Exit code: 0 when the call went through (every memory is now tagged under
 * the search text, by this call or by a live tag a backfill write left
 * alone), 1 when nothing was written.
 */

import { Command, Option } from 'commander';
import chalk from 'chalk';
import { connectDaemon, DaemonUnavailableError } from '../lib/daemon-client.js';
import { quoteSearchText } from '../lib/recall-format.js';
import { stripControls } from '../lib/sanitize.js';
import type { TagResult, TaggedMemory } from '../daemon/tag-handler.js';
import type { TagSource } from '../db/tag-queries.js';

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

/**
 * What to print when `--source backfill` reached a daemon from before the
 * option: it ignored the source and wrote live tags. Names the tags it added
 * and the command that removes them, since removing backfilled tags by source
 * would miss them. A tag that was already there only had its time moved and
 * is not listed: it was a live tag before this call.
 */
export function oldDaemonBackfillLines(query: string, tagged: TaggedMemory[]): string[] {
  const added = [...new Set(tagged.filter((t) => !t.updated).map((t) => t.id))];
  const lines = [
    'think tag: the running daemon is older than this think and wrote live tags, not backfilled ones.',
  ];
  if (added.length > 0) {
    lines.push(
      'think tag: remove the tags it added with:',
      `  think untag ${added.map((id) => shown(id, 40)).join(' ')} --search ${quoteSearchText(query)}`,
    );
  } else {
    lines.push('think tag: it added no tags: these memories were already tagged under this search.');
  }
  lines.push('think tag: then restart the daemon: think daemon stop, then think daemon start');
  return lines;
}

/** Render a tag result. Returns the lines for stdout and stderr. */
export function formatTagResult(result: TagResult): { out: string[]; err: string[] } {
  const search = quoteSearchText(result.query);
  if (result.ok) {
    // A live tag a backfill write left alone was not tagged by this call.
    const n = result.tagged.filter((t) => !t.kept).length;
    const kind = result.source === 'backfill' ? ' (backfill)' : '';
    const out = [`tagged ${n} ${n === 1 ? 'memory' : 'memories'} under ${search}${kind}`];
    for (const t of result.tagged) {
      const note = t.kept
        ? chalk.dim('  (already tagged under this search in a live session; left as it is)')
        : t.updated ? chalk.dim('  (already tagged under this search; time updated)') : '';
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
  .addOption(
    new Option('--source <source>', 'where the tags come from: a live session, or the backfill pass over past sessions')
      .choices(['live', 'backfill'])
      .default('live'),
  )
  .addHelpText('after', `
Tag only the memories that had real value, not everything recall returned.
Run it any time while the recall response is still in context: straight
away, or later once a memory's value is clear. Tagging a memory again
under the identical search text updates that tag's time.

Every id must match exactly one memory. An unknown id, or a shortened id
that matches several memories, fails the whole command and nothing is
written. Each tag is stored in the index of the cortex that holds the
memory, and tags never leave this machine.

--source backfill is for the one-off pass over past session transcripts
(docs/backfill-tagging.md), not for a live session. It marks the tags as
backfilled, so think untag --all --source backfill removes them and nothing
else. A backfill write never changes a tag written in a live session: a
memory already tagged live under the identical search text is left as it is.

Examples:
  think tag "auth token rotation" 019a3f2c 019a41d7
  think tag --source backfill -- "auth token rotation" 019a3f2c-5b1e-7c44-9d2a-0f6e8b7a1c33`)
  .action(async (searchText: string, ids: string[], opts: { source: TagSource }) => {
    const source: TagSource = opts.source;
    if (searchText.trim().length === 0) {
      console.error(chalk.red('think tag: the search text is empty; pass the text you gave think recall.'));
      process.exitCode = 1;
      return;
    }

    let result: TagResult;
    try {
      const client = await connectDaemon();
      try {
        result = (await client.call('tag', { query: searchText, ids, source })) as TagResult;
      } finally {
        try { client.close(); } catch { /* best-effort */ }
      }
    } catch (err) {
      for (const line of daemonErrorLines(err)) console.error(chalk.red(line));
      console.error(chalk.red('think tag: nothing was tagged.'));
      process.exitCode = 1;
      return;
    }

    // A daemon from before --source ignores it and writes live tags. Say so
    // rather than report a backfill that did not happen.
    if (result.ok && source === 'backfill' && result.source !== 'backfill') {
      for (const line of oldDaemonBackfillLines(result.query, result.tagged)) console.error(chalk.red(line));
      process.exitCode = 1;
      return;
    }

    const { out, err } = formatTagResult(result);
    for (const line of out) console.log(line);
    for (const line of err) console.error(chalk.red(line));
    if (!result.ok) process.exitCode = 1;
  });

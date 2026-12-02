/**
 * `think untag <id>...` — AGT-2844 (think 4.0, D-13/D-31/D-38).
 *
 * Removes tags: an agent changes its mind about a memory's value partway
 * through a session (D-13), or a user clears their tags and starts again
 * from the memories (D-31).
 *
 *   think untag <id>...                        every tag on those memories
 *   think untag <id>... --search "<text>"      only tags under that exact search text
 *   think untag --all                          every tag in the cortex
 *   think untag --all --source backfill        only the backfilled tags
 *
 * Ids resolve exactly as `think tag` resolves them (shortened, any case,
 * across the cortexes `think recall` searches); an unknown or ambiguous id
 * fails the whole command and nothing is removed. `--all` covers the active
 * cortex, or the one named with `-C`.
 *
 * Only the tags table changes: memories are never touched, and nothing is
 * queued for sync (tags never leave the machine). No embedding is needed, so
 * the command works on the index directly and does not need the daemon.
 *
 * Exit code: 0 when the command ran (removing nothing is not an error),
 * 1 on bad arguments or an id that does not resolve.
 */

import { Command, Option } from 'commander';
import chalk from 'chalk';
import { getConfig } from '../lib/config.js';
import { quoteSearchText } from '../lib/recall-format.js';
import { stripControls } from '../lib/sanitize.js';
import { removeTags, type TagFilter, type TagSource } from '../db/tag-queries.js';
import { resolveMemoryIds, MAX_TAG_IDS, type IdResolution } from '../daemon/tag-handler.js';

/** Text that may come from a peer cortex or the command line, safe to print on one line. */
function shown(text: string, max = 80): string {
  const oneLine = stripControls(text.replace(/\s+/g, ' ')).trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Error lines for ids that did not resolve. Empty when every id resolved. */
function resolutionErrorLines(r: IdResolution): string[] {
  const err: string[] = [];
  for (const id of r.invalid) {
    err.push(`think untag: '${shown(id, 40)}' is not a memory id (ids are made of letters, digits and dashes)`);
  }
  for (const id of r.unknown) {
    err.push(`think untag: no memory has the id '${shown(id, 40)}'`);
  }
  for (const a of r.ambiguous) {
    err.push(`think untag: '${shown(a.given, 40)}' matches more than one memory; give more of the id:`);
    for (const m of a.matches) err.push(`  [${shown(m.cortex, 40)}] ${shown(m.id, 40)}`);
    if (a.more) err.push('  …and more');
  }
  if (err.length > 0) err.push('think untag: nothing was removed.');
  return err;
}

/** "3 backfilled tags under "x"": the count, naming the filter. */
function tagsText(n: number, filter: TagFilter): string {
  const kind = filter.source === 'backfill' ? 'backfilled ' : filter.source === 'live' ? 'live ' : '';
  const under = filter.query !== undefined ? ` under ${quoteSearchText(filter.query)}` : '';
  return `${n} ${kind}${n === 1 ? 'tag' : 'tags'}${under}`;
}

export interface UntagOptions {
  search?: string;
  all?: boolean;
  source?: TagSource;
}

/**
 * Run an untag. Returns the lines for stdout and stderr and whether it
 * succeeded; `cortex` is the cortex `--all` covers.
 */
export function runUntag(
  ids: string[],
  opts: UntagOptions,
  cortex: string | undefined,
): { ok: boolean; out: string[]; err: string[] } {
  const fail = (line: string) => ({ ok: false, out: [], err: [`think untag: ${line}`] });

  if (opts.search !== undefined && opts.search.trim().length === 0) {
    return fail('the --search text is empty; pass the search text the tags were written under.');
  }
  const filter: TagFilter = { query: opts.search, source: opts.source };

  if (opts.all) {
    if (ids.length > 0) return fail('give memory ids or --all, not both.');
    if (!cortex) return fail('no active cortex. Run: think cortex switch <name>, or pass -C <name>.');
    const removed = removeTags(cortex, 'all', filter);
    return {
      ok: true,
      out: [`removed ${tagsText(removed, filter)} in ${chalk.cyan(`[${shown(cortex, 40)}]`)}`],
      err: [],
    };
  }

  if (ids.length === 0) return fail('give the ids of the memories to untag, or --all.');
  if (ids.length > MAX_TAG_IDS) return fail(`at most ${MAX_TAG_IDS} ids per call, got ${ids.length}.`);

  const resolution = resolveMemoryIds(ids, 'think untag');
  const errors = resolutionErrorLines(resolution);
  if (errors.length > 0) return { ok: false, out: [], err: errors };

  // Group by cortex; the same memory named twice is untagged once.
  const perCortex = new Map<string, Set<string>>();
  for (const r of resolution.resolved) {
    for (const c of r.cortexes) {
      const s = perCortex.get(c) ?? new Set<string>();
      s.add(r.id);
      perCortex.set(c, s);
    }
  }
  const memories = new Set(resolution.resolved.map((r) => r.id));

  let total = 0;
  const lines: string[] = [];
  for (const [c, set] of perCortex) {
    const n = removeTags(c, [...set], filter);
    total += n;
    if (perCortex.size > 1) lines.push(`  ${chalk.cyan(`[${shown(c, 40)}]`)} ${plural(n, 'tag', 'tags')}`);
  }
  return {
    ok: true,
    out: [
      `removed ${tagsText(total, filter)} from ${plural(memories.size, 'memory', 'memories')}`,
      ...lines,
    ],
    err: [],
  };
}

export const untagCommand = new Command('untag')
  .description('Remove tags from memories, or every tag in the cortex')
  .argument('[ids...]', 'ids of the memories whose tags to remove (shortened ids from think recall work)')
  .option('--search <text>', 'only remove tags written under this exact search text')
  .option('--all', 'remove every tag in the cortex (the active one, or -C <name>)')
  .addOption(
    new Option('--source <source>', 'only remove tags from this source').choices(['live', 'backfill']),
  )
  .addHelpText('after', `
Memories are never changed: only their tags are removed. Every id must
match exactly one memory; an unknown id, or a shortened id that matches
several memories, fails the whole command and nothing is removed.

Examples:
  think untag 019a3f2c                              # every tag on this memory
  think untag 019a3f2c --search "auth token rotation"
  think untag --all                                 # clear the cortex's tags
  think untag --all --source backfill               # only the backfilled ones
  think untag --all --search "auth token rotation"  # one search, whole cortex`)
  .action(function (this: Command, ids: string[], opts: UntagOptions) {
    const globalOpts = this.optsWithGlobals() as { cortex?: string };
    const cortex = globalOpts.cortex ?? getConfig().cortex?.active;

    let result: { ok: boolean; out: string[]; err: string[] };
    try {
      result = runUntag(ids, opts, cortex);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`think untag: ${msg}`));
      console.error(chalk.red('think untag: nothing was removed.'));
      process.exitCode = 1;
      return;
    }
    for (const line of result.out) console.log(line);
    for (const line of result.err) console.error(chalk.red(line));
    if (!result.ok) process.exitCode = 1;
  });

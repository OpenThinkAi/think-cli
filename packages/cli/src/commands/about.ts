/**
 * `think about "<search text>"` — AGT-2845 (think 4.0, D-14/D-15/D-20/D-38).
 *
 * Returns the memories tagged under similar searches. It reads only the tags
 * table: the search text is embedded and compared with the search texts of
 * past tags, and the memories those tags point at are fetched by id. It does
 * not search the memories themselves, so a memory nobody tagged is never
 * returned however well its text matches — `think recall` is the search.
 *
 * The output is the same whoever runs it (D-15) and carries no memory ids
 * (D-20). With nothing to return it prints nothing and exits 0. It writes
 * nothing. The read goes through the daemon, which holds the embedding model.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { connectDaemon, DaemonUnavailableError } from '../lib/daemon-client.js';
import { formatAboutResponse } from '../lib/about-format.js';
import type { AboutResult } from '../daemon/about-handler.js';

/** What to print when the daemon request itself fails. */
export function daemonErrorLines(err: unknown): string[] {
  if (err instanceof DaemonUnavailableError) {
    return [
      'think about: the daemon is required to read tags (it embeds the search text), ' +
        `and it could not be reached or started: ${err.message}`,
      `think about: see ${err.logPath}, or run: think doctor`,
    ];
  }
  const raw = err instanceof Error ? err.message : String(err);
  const m = /^daemon error \[([^\]]+)\]: ([\s\S]*)$/.exec(raw);
  if (m && m[1] === 'method_not_found') {
    return [
      'think about: the running daemon is older than this think and cannot read tags. ' +
        'Restart it: think daemon stop, then think daemon start',
    ];
  }
  return [`think about: ${m ? m[2] : raw}`];
}

/** A number given on the command line, or an error line. `undefined` when the flag was not given. */
function numberFlag(raw: string | undefined, name: string): number | undefined | { error: string } {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (raw.trim().length === 0 || !Number.isFinite(n)) {
    return { error: `think about: ${name} must be a number, got '${raw}'` };
  }
  return n;
}

export const aboutCommand = new Command('about')
  .description('Return the memories tagged under searches similar to this one')
  .argument('<search-text>', 'the search text to look tags up with')
  .option('--limit <n>', 'most memories to return, 1 to 50 (default: the about.limit setting, else 5)')
  .option('--threshold <n>', 'how close a past search must be, from -1 to 1 (default: the about.threshold setting, else 0.75)')
  .addHelpText('after', `
Reads only the tags that think tag wrote. It finds past searches close to
this one and returns the memories they tagged. It does not search the
memories themselves: to search, run think recall.

A memory tagged by more similar searches comes first; between equals, the
newer memory comes first. A tag whose memory has been deleted is skipped.
With nothing to return it prints nothing and exits 0.

The output carries no memory ids, so what it returns cannot be tagged.
Tags come only from a think recall.

Settings:
  think config set about.limit 5         most memories returned (1 to 50)
  think config set about.threshold 0.75  how close a past search must be

Measuring and tuning:
  https://github.com/OpenThinkAi/think-cli/blob/main/docs/tuning-tags.md

Example:
  think about "auth token rotation"`)
  .action(async (searchText: string, opts: { limit?: string; threshold?: string }) => {
    if (searchText.trim().length === 0) {
      console.error(chalk.red('think about: the search text is empty.'));
      process.exitCode = 1;
      return;
    }
    const limit = numberFlag(opts.limit, '--limit');
    const threshold = numberFlag(opts.threshold, '--threshold');
    for (const flag of [limit, threshold]) {
      if (typeof flag === 'object') {
        console.error(chalk.red(flag.error));
        process.exitCode = 1;
        return;
      }
    }

    let result: AboutResult;
    try {
      const client = await connectDaemon();
      try {
        result = (await client.call('about', {
          query: searchText,
          ...(typeof limit === 'number' ? { limit } : {}),
          ...(typeof threshold === 'number' ? { threshold } : {}),
        })) as AboutResult;
      } finally {
        try { client.close(); } catch { /* best-effort */ }
      }
    } catch (err) {
      for (const line of daemonErrorLines(err)) console.error(chalk.red(line));
      process.exitCode = 1;
      return;
    }

    const output = formatAboutResponse(result.query, result.memories);
    if (output.length > 0) console.log(output);
  });

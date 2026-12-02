/**
 * `think past-recalls` — AGT-2865 (think 4.0, D-35).
 *
 * Lists the recalls agents ran in past Claude Code sessions, read from the
 * session transcripts, as input to the backfill judging pass: for each
 * recall, the search text, the ids it returned and the assistant text that
 * followed. One JSON object per line:
 *
 *   {"search":"…","ids":["…"],"followed":"…","session":"…","ts":"…","cwd":"…","transcript":"…"}
 *
 * Ids no longer in the index (forgotten, or from a cortex this machine does
 * not hold) are dropped; a recall left with none is skipped. The same tool
 * call copied into several transcripts is listed once.
 *
 * `--memories` (AGT-2866) adds each id's memory text, so the judging pass
 * can tell which of the returned memories the following text used:
 *
 *   "memories":[{"id":"…","text":"…"}]
 *
 * Read-only: no model call, no daemon, no tags written. The transcripts are
 * read from `$CLAUDE_CONFIG_DIR/projects` (else `~/.claude/projects`), or the
 * folder or file given with `--dir`.
 */

import fs from 'node:fs';
import { Command } from 'commander';
import chalk from 'chalk';
import { recallCommand } from './recall.js';
import { resolveMemoryIds } from '../daemon/tag-handler.js';
import { getLiveMemoriesByIds } from '../db/memory-queries.js';
import {
  defaultTranscriptsDir,
  listTranscriptFiles,
  recallsInTranscript,
  type RecallArgSpec,
  type TranscriptRecall,
} from '../lib/transcript-recalls.js';

/** The `think recall` options that take a value, read from the command itself. */
export function recallArgSpec(): RecallArgSpec {
  const valueFlags = new Set<string>(['-C', '--cortex']);
  for (const opt of recallCommand.options) {
    if (opt.required || opt.optional) {
      if (opt.short) valueFlags.add(opt.short);
      if (opt.long) valueFlags.add(opt.long);
    }
  }
  return { valueFlags };
}

/** One output record: what the judging pass reads. */
export interface PastRecallRecord {
  search: string;
  ids: string[];
  followed: string;
  session: string | null;
  ts: string | null;
  cwd: string | null;
  transcript: string;
  /** With `--memories`: the text of each id's memory, in the order of `ids`. */
  memories?: { id: string; text: string }[];
}

/** Longest memory text `--memories` prints, in characters; longer text is cut and ends with `…`. */
export const MEMORY_TEXT_MAX_CHARS = 2000;

/**
 * Read every transcript under `dir` (a folder, or one `.jsonl` file) and
 * return the records to print: duplicates removed, ids checked against the
 * index, recalls with no live ids left out. With `memories`, each record
 * also carries the text of its memories, read from the index.
 */
export async function collectPastRecalls(
  dir: string,
  opts: { memories?: boolean } = {},
): Promise<PastRecallRecord[]> {
  const spec = recallArgSpec();
  const files = fs.existsSync(dir) && fs.statSync(dir).isFile() ? [dir] : listTranscriptFiles(dir);

  const seen = new Set<string>();
  const found: TranscriptRecall[] = [];
  for (const file of files) {
    let recalls: TranscriptRecall[];
    try {
      recalls = await recallsInTranscript(file, spec);
    } catch {
      continue; // unreadable transcript: skip it
    }
    for (const r of recalls) {
      if (seen.has(r.toolUseId)) continue;
      seen.add(r.toolUseId);
      found.push(r);
    }
  }
  if (found.length === 0) return [];

  // One lookup for every id: which are still memories in the index. Ids that
  // are not memory ids (a peer's odd id) come back invalid and are dropped.
  const allIds = [...new Set(found.flatMap((r) => r.ids))];
  const live = new Map<string, string>();
  const holders = new Map<string, Set<string>>(); // cortex -> the live ids it holds
  for (const r of resolveMemoryIds(allIds, 'think past-recalls').resolved) {
    // Only a full id counts: a recall printed full ids, so a prefix match
    // would be a different memory.
    if (r.id === r.given || r.id === r.given.toLowerCase()) {
      live.set(r.given, r.id);
      const held = holders.get(r.cortexes[0]) ?? new Set<string>();
      held.add(r.id);
      holders.set(r.cortexes[0], held);
    }
  }

  // The memory text, one read per cortex. Each memory is read from the first
  // cortex that holds it (the same memory in each).
  const text = new Map<string, string>();
  if (opts.memories) {
    for (const [cortex, ids] of holders) {
      for (const m of getLiveMemoriesByIds(cortex, [...ids])) {
        text.set(
          m.id,
          m.content.length > MEMORY_TEXT_MAX_CHARS ? `${m.content.slice(0, MEMORY_TEXT_MAX_CHARS)}…` : m.content,
        );
      }
    }
  }

  const out: PastRecallRecord[] = [];
  for (const r of found) {
    const ids = [...new Set(r.ids.map((id) => live.get(id)).filter((id): id is string => id !== undefined))];
    if (ids.length === 0) continue;
    out.push({
      search: r.search,
      ids,
      followed: r.followed,
      session: r.session,
      ts: r.ts,
      cwd: r.cwd,
      transcript: r.transcript,
      ...(opts.memories ? { memories: ids.map((id) => ({ id, text: text.get(id) ?? '' })) } : {}),
    });
  }
  return out;
}

export const pastRecallsCommand = new Command('past-recalls')
  .description('List past recalls from Claude Code transcripts, one JSON object per line')
  .option('--dir <path>', 'transcripts folder or file (default: $CLAUDE_CONFIG_DIR/projects, else ~/.claude/projects)')
  .option('--memories', "add each id's memory text to its record, for the judging pass")
  .addHelpText('after', `
Each line is one recall: the search text, the ids it returned that are
still in the index, and the assistant text that followed it (up to the next
user prompt, at most 4000 characters):

  {"search":"…","ids":["…"],"followed":"…","session":"…","ts":"…","cwd":"…","transcript":"…"}

A recall whose ids are all gone from the index is skipped. Nothing is
written and no model is called; the backfill judging pass reads this output
and writes tags with think tag --source backfill (docs/backfill-tagging.md).

With --memories each record also carries the text of its memories (at most
2000 characters each), in the order of ids:

  "memories":[{"id":"…","text":"…"}]

Examples:
  think past-recalls > recalls.jsonl
  think past-recalls --memories > recalls.jsonl
  think past-recalls --dir ~/.claude-work/projects`)
  .action(async (opts: { dir?: string; memories?: boolean }) => {
    const dir = opts.dir ?? defaultTranscriptsDir();
    if (!fs.existsSync(dir)) {
      console.error(chalk.red(`think past-recalls: no transcripts at ${dir}`));
      process.exitCode = 1;
      return;
    }
    let records: PastRecallRecord[];
    try {
      records = await collectPastRecalls(dir, { memories: opts.memories === true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`think past-recalls: ${msg}`));
      process.exitCode = 1;
      return;
    }
    for (const r of records) process.stdout.write(JSON.stringify(r) + '\n');
  });

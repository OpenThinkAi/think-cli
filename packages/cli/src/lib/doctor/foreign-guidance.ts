/**
 * Check: think guidance in CLAUDE.md / AGENTS.md that think did not write
 * (think-cli#123).
 *
 * Hand-written sections and team wrapper scripts put their own think
 * instructions next to think's managed block: a "Team Context" section, or a
 * line telling agents to run `think recall` before every task while think's
 * block says the hook already does. Nothing detects the contradiction, and the
 * agent follows whichever it read last.
 *
 * Such text is often deliberate. `think doctor --ack foreign-guidance` records
 * what is there now as intentional, per file and by a hash of the flagged
 * lines, so the check goes quiet and speaks again only if that text changes.
 *
 * This check reads the files think knows about, cuts out everything between
 * think's own markers, and reports what is left that reads as think guidance.
 * It reports only. It never edits: the text belongs to the user, and whether
 * it conflicts is their call.
 *
 * Kept deliberately narrow, because a warning on every repo that mentions
 * think would be ignored within a week. A finding needs one of:
 *
 *  - a heading that names think or one of its commands;
 *  - a heading think's own templates use ("Work Logging", "Team Context",
 *    "Context Recall", "Iterative Learning") whose section mentions a think
 *    command;
 *  - a prose instruction to run `think recall` (not one saying it is not
 *    needed).
 *
 * A sentence that merely mentions think, a code sample, or a README is not a
 * finding.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listRegisteredBlocks } from '../block-registry.js';
import { getThinkDir } from '../paths.js';
import { ADDENDUM_BEGIN_MARKER, ADDENDUM_END_MARKER } from '../team-addendum.js';
import { safeLabel } from '../team-settings.js';
import { RETRO_UPSERT, WORKLOG_UPSERT } from '../../commands/init.js';
import { plural, result, type CheckResult } from './types.js';

export const FOREIGN_GUIDANCE_CHECK_ID = 'foreign-guidance';

export interface ForeignGuidanceFinding {
  path: string;
  /** 1-based line in the file as it is on disk. */
  line: number;
  text: string;
}

export interface ForeignGuidanceOptions {
  /** Files to read. Tests MUST inject; production derives them from the block registry, HOME and cwd. */
  files?: string[];
  readFile?: (filePath: string) => string | null;
  /** Acknowledged guidance: file path to the hash of its flagged lines. Tests inject; production reads the acks file. */
  acks?: Record<string, string>;
}

/** Where acknowledgements are kept: `{ "<file path>": "<sha256 of its flagged lines>" }`. */
export function foreignGuidanceAcksPath(): string {
  return path.join(getThinkDir(), 'foreign-guidance-acks.json');
}

/**
 * The identity of one file's flagged guidance: a hash of the flagged lines'
 * text, in order. Line numbers are left out, so moving the section does not
 * undo an acknowledgement; changing, adding or removing a flagged line does.
 */
export function guidanceHash(findings: ForeignGuidanceFinding[]): string {
  return createHash('sha256').update(findings.map((f) => f.text).join('\n'), 'utf8').digest('hex');
}

function readAcks(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(foreignGuidanceAcksPath(), 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
  } catch {
    return {};
  }
}

/** Findings per file, for the files that have any. */
function scan(options: ForeignGuidanceOptions): { read: number; byFile: Map<string, ForeignGuidanceFinding[]> } {
  const files = options.files ?? defaultFiles();
  const readFile = options.readFile ?? defaultReadFile;
  const byFile = new Map<string, ForeignGuidanceFinding[]>();
  let read = 0;
  for (const filePath of files) {
    const content = readFile(filePath);
    if (content === null) continue;
    read += 1;
    const findings = findForeignGuidance(filePath, content);
    if (findings.length > 0) byFile.set(filePath, findings);
  }
  return { read, byFile };
}

/**
 * Record every file's currently flagged guidance as intentional
 * (`think doctor --ack foreign-guidance`). Replaces the whole record, so an
 * acknowledgement for a file that no longer has guidance is dropped.
 */
export function acknowledgeForeignGuidance(
  options: Omit<ForeignGuidanceOptions, 'acks'> = {},
): { files: number; findings: number } {
  const { byFile } = scan(options);
  const acks: Record<string, string> = {};
  let findings = 0;
  for (const [filePath, found] of byFile) {
    acks[filePath] = guidanceHash(found);
    findings += found.length;
  }
  const target = foreignGuidanceAcksPath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(acks, null, 2) + '\n', 'utf-8');
  return { files: byFile.size, findings };
}

const MARKER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  [WORKLOG_UPSERT.beginMarker, WORKLOG_UPSERT.endMarker],
  [RETRO_UPSERT.beginMarker, RETRO_UPSERT.endMarker],
  [ADDENDUM_BEGIN_MARKER, ADDENDUM_END_MARKER],
];

const THINK_COMMAND = /\bthink\s+(recall|sync|retro|event|brief|memory|cortex|list)\b/i;
/** A heading that is nothing but think's name, optionally with a generic noun. */
const THINK_NAME_HEADING =
  /^(open-?think|think(-cli)?)(\s+(cli|memory|setup|usage|integration|workflow|instructions|rules|guidance))?$/i;
/** Headings think's own templates (or team wrappers imitating them) use. */
const TEMPLATE_HEADING = /\b(work logging|team context|context recall|iterative learning)\b/i;
const IMPERATIVE = /\b(run|always|must|before|first|every|should)\b/i;
const NEGATION = /\b(don't|do not|no need|needn't|never|not need|without)\b/i;
/** How many lines of a template-style section are searched for a think command. */
const SECTION_LOOKAHEAD = 40;

/**
 * Blank out every managed region, keeping line count intact so findings carry
 * the real line number. A BEGIN with no END after it blanks nothing: better a
 * possible extra finding than hiding the rest of the file.
 */
function blankManagedRegions(content: string): string {
  let out = content;
  for (const [begin, end] of MARKER_PAIRS) {
    let cursor = 0;
    for (;;) {
      const start = out.indexOf(begin, cursor);
      if (start === -1) break;
      const stop = out.indexOf(end, start + begin.length);
      if (stop === -1) break;
      const region = out.slice(start, stop + end.length);
      out = out.slice(0, start) + region.replace(/[^\n]/g, ' ') + out.slice(stop + end.length);
      cursor = stop + end.length;
    }
  }
  return out;
}

/**
 * The prose of the section starting at `from`: up to the next heading or
 * `SECTION_LOOKAHEAD` lines, with fenced code left out (a `#` comment inside a
 * fence is not a heading, and a command in a sample is not an instruction).
 */
function sectionProse(lines: string[], from: number): string {
  const prose: string[] = [];
  let inFence = false;
  for (let i = from; i < lines.length && i < from + SECTION_LOOKAHEAD; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^#{1,6}\s/.test(line)) break;
    prose.push(line);
  }
  return prose.join('\n');
}

/** Findings in one file's text. Exported for tests. */
export function findForeignGuidance(filePath: string, content: string): ForeignGuidanceFinding[] {
  const lines = blankManagedRegions(content).split('\n');
  const findings: ForeignGuidanceFinding[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const text = heading[1].replace(/[`*_]/g, '').trim();
      let hit = THINK_NAME_HEADING.test(text) || THINK_COMMAND.test(text);
      if (!hit && TEMPLATE_HEADING.test(text)) {
        hit = THINK_COMMAND.test(sectionProse(lines, i + 1));
      }
      if (hit) findings.push({ path: filePath, line: i + 1, text: safeLabel(line.trim(), 80) });
      continue;
    }

    if (/\bthink\s+recall\b/i.test(line) && IMPERATIVE.test(line) && !NEGATION.test(line)) {
      findings.push({ path: filePath, line: i + 1, text: safeLabel(line.trim(), 80) });
    }
  }
  return findings;
}

/** CLAUDE.md / AGENTS.md think knows about: registered files, their siblings, the global file, and cwd. */
function defaultFiles(): string[] {
  const files = new Set<string>();
  const addDir = (dir: string) => {
    files.add(path.join(dir, 'CLAUDE.md'));
    files.add(path.join(dir, 'AGENTS.md'));
  };
  for (const entry of listRegisteredBlocks()) {
    files.add(entry.path);
    addDir(path.dirname(entry.path));
  }
  files.add(path.join(os.homedir(), '.claude', 'CLAUDE.md'));
  addDir(process.cwd());
  return [...files].sort();
}

function defaultReadFile(filePath: string): string | null {
  try {
    // A CLAUDE.md past a megabyte is not one this check should be reading.
    if (fs.statSync(filePath).size > 1024 * 1024) return null;
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

export function checkForeignGuidance(options: ForeignGuidanceOptions = {}): CheckResult {
  const { read, byFile } = scan(options);
  const acks = options.acks ?? readAcks();

  const findings: ForeignGuidanceFinding[] = [];
  let acknowledged = 0;
  for (const [filePath, found] of byFile) {
    if (acks[filePath] === guidanceHash(found)) {
      acknowledged += 1;
    } else {
      findings.push(...found);
    }
  }

  if (findings.length === 0) {
    const scope = plural(read, 'CLAUDE.md / AGENTS.md file');
    return result(
      FOREIGN_GUIDANCE_CHECK_ID,
      'pass',
      acknowledged === 0
        ? `No think guidance outside think's managed markers in ${scope}.`
        : `No new think guidance outside think's managed markers in ${scope} (${plural(acknowledged, 'file')} with acknowledged guidance).`,
    );
  }

  const shown = findings.slice(0, 4).map((f) => `${f.path}:${f.line} "${f.text}"`).join('; ');
  const more = findings.length > 4 ? `; and ${findings.length - 4} more` : '';
  return result(
    FOREIGN_GUIDANCE_CHECK_ID,
    'warn',
    `${plural(findings.length, 'piece')} of think guidance outside think's managed markers, which may contradict the managed block: ${shown}${more}. ` +
      'If it is there on purpose, `think doctor --ack foreign-guidance` accepts it until that text changes. think does not edit it.',
  );
}

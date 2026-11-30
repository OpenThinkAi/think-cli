/**
 * The team addendum's place in CLAUDE.md / AGENTS.md (think-cli#123).
 *
 * The addendum is text from a cortex's team settings document that ends up
 * where agents read instructions, so it is the most sensitive thing a team
 * document carries. The rules that keep it bounded live in two places:
 *
 *  - `team-settings.ts` decides WHAT text may be written: only the exact text
 *    this machine's user accepted (`think team addendum accept`), pinned by
 *    SHA-256. A changed addendum is never written until it is accepted again.
 *  - this module decides WHERE and HOW: in its own marker pair, in the files
 *    that already carry think's work-log block and nowhere else, labelled with
 *    the cortex it came from, and removable without a trace.
 *
 * It never creates a file and never touches text outside its own markers.
 */

import fs from 'node:fs';
import { listRegisteredBlocks } from './block-registry.js';
import { WORKLOG_UPSERT } from '../commands/init.js';

export const ADDENDUM_BEGIN_MARKER =
  '<!-- think:team-addendum:begin (team guidance from a cortex\'s team settings, accepted on this machine with `think team addendum accept` — do not edit between markers) -->';
export const ADDENDUM_END_MARKER = '<!-- think:team-addendum:end -->';

/** The block as written to disk, markers included, ending in a newline. */
export function buildAddendumBlock(cortex: string, text: string, hash: string): string {
  const name = cortex.replace(/[^A-Za-z0-9._/-]/g, '').slice(0, 80) || 'unnamed';
  return [
    ADDENDUM_BEGIN_MARKER,
    `# Team guidance (cortex: ${name})`,
    '',
    `_Supplied by the team settings of the \`${name}\` cortex, not by think. sha256 ${hash.slice(0, 12)}. Remove with \`think team addendum remove\`._`,
    '',
    text,
    ADDENDUM_END_MARKER,
    '',
  ].join('\n');
}

export interface AddendumSyncFailure {
  path: string;
  reason: string;
}

export interface AddendumSyncResult {
  /** Files whose addendum block was written or rewritten. */
  written: string[];
  /** Files an addendum block was removed from. */
  removed: string[];
  failures: AddendumSyncFailure[];
}

type Located =
  | { kind: 'absent' }
  | { kind: 'present'; start: number; end: number }
  | { kind: 'ambiguous' };

/** Find the one addendum block in `content`, or say there is none / it is unclear. */
function locate(content: string): Located {
  const begin = content.indexOf(ADDENDUM_BEGIN_MARKER);
  const end = content.indexOf(ADDENDUM_END_MARKER);
  if (begin === -1 && end === -1) return { kind: 'absent' };
  if (begin === -1 || end === -1 || end < begin) return { kind: 'ambiguous' };
  // A second BEGIN or END means hand edits; never guess which pair is ours.
  if (content.indexOf(ADDENDUM_BEGIN_MARKER, begin + 1) !== -1) return { kind: 'ambiguous' };
  if (content.indexOf(ADDENDUM_END_MARKER, end + 1) !== -1) return { kind: 'ambiguous' };
  return { kind: 'present', start: begin, end: end + ADDENDUM_END_MARKER.length };
}

/** `content` with the addendum block set to `block`, or removed when `block` is null. */
function rewrite(content: string, block: string | null): string | { error: string } {
  const found = locate(content);
  if (found.kind === 'ambiguous') {
    return { error: 'the team addendum markers are damaged or duplicated; fix or delete them by hand' };
  }

  if (found.kind === 'present') {
    const before = content.slice(0, found.start);
    let after = content.slice(found.end);
    if (after.startsWith('\n')) after = after.slice(1);
    if (block !== null) return before + block + after;
    // Removal: drop the blank line that separated the block from what came
    // before it, so removing leaves the file as it was before the block.
    return before.replace(/\n\n$/, '\n') + after;
  }

  if (block === null) return content;

  // First write: directly after think's work-log block, so the two read as
  // one section and the addendum is not mistaken for the user's own text.
  const worklogEnd = content.indexOf(WORKLOG_UPSERT.endMarker);
  if (worklogEnd === -1) {
    return { error: 'the file no longer carries think\'s work-log block' };
  }
  let insertAt = worklogEnd + WORKLOG_UPSERT.endMarker.length;
  if (content[insertAt] === '\n') insertAt += 1;
  const before = content.slice(0, insertAt);
  const after = content.slice(insertAt);
  return `${before}${before.endsWith('\n') ? '' : '\n'}\n${block}${after}`;
}

/** Every file that carries think's work-log block, per the block registry. */
function targetFiles(): string[] {
  const paths = listRegisteredBlocks()
    .filter((entry) => entry.kind !== 'retro')
    .map((entry) => entry.path);
  return [...new Set(paths)].sort();
}

/**
 * Make every work-log file carry exactly `addendum` (the accepted text), or
 * no addendum when it is null. Idempotent; never throws; a file that cannot
 * be handled is reported and the rest are still done.
 */
export function syncTeamAddendum(
  addendum: { cortex: string; text: string; hash: string } | null,
  options: { dryRun?: boolean } = {},
): AddendumSyncResult {
  const result: AddendumSyncResult = { written: [], removed: [], failures: [] };
  const block = addendum ? buildAddendumBlock(addendum.cortex, addendum.text, addendum.hash) : null;

  for (const filePath of targetFiles()) {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const next = rewrite(content, block);
      if (typeof next !== 'string') {
        result.failures.push({ path: filePath, reason: next.error });
        continue;
      }
      if (next === content) continue;
      if (!options.dryRun) fs.writeFileSync(filePath, next, 'utf-8');
      (block === null ? result.removed : result.written).push(filePath);
    } catch (err) {
      result.failures.push({ path: filePath, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

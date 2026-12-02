/**
 * Past recalls from Claude Code session transcripts — AGT-2865 (think 4.0, D-35).
 *
 * The tags table starts empty; the evidence for which memories were useful in
 * the past sits in session transcripts. This module reads them and returns,
 * for each recall an agent ran, the search text, the ids recall returned and
 * the assistant text that followed, for the backfill judging pass.
 *
 * Transcripts are JSONL files under `<claude config dir>/projects/` (one per
 * session, plus `subagents/*.jsonl` for subagents). The lines that matter:
 *
 *   {"type":"assistant","message":{"content":[{"type":"tool_use","id":…,"name":"Bash","input":{"command":"think recall \"…\""}}]}}
 *   {"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":…,"content":"<recall output>"}]}}
 *   {"type":"assistant","message":{"content":[{"type":"text","text":"Recalled: …"}]}}
 *
 * A recall counts when the tool call ran `think recall` (or a `think_recall`
 * tool) and its output carries memory ids: `<recall-result … id="…">`
 * wrappers (the agent-facing form) or a `--json` response. The search text is
 * the output's `search:` line when there is one (think 4.0), else the query
 * parsed from the command.
 *
 * Pure parsing: no model call, no daemon, no writes. Checking the ids against
 * the index is the caller's job (`think past-recalls`).
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';

/** One recall found in a transcript. */
export interface TranscriptRecall {
  /** The search text the recall ran with. */
  search: string;
  /** Ids recall returned, in the order it returned them, without repeats. */
  ids: string[];
  /** Assistant text after the recall's output, up to the next user prompt. */
  followed: string;
  /** Session id from the transcript, when present. */
  session: string | null;
  /** Timestamp of the recall's output line, when present. */
  ts: string | null;
  /** Working directory of the session at the recall, when present. */
  cwd: string | null;
  /** Absolute path of the transcript file. */
  transcript: string;
  /** The tool call's id; the same call copied into another transcript is listed once. */
  toolUseId: string;
}

/** Longest `followed` text kept, in characters; longer text is cut and ends with `…`. */
export const FOLLOWED_MAX_CHARS = 4000;

/** The Claude Code transcripts folder: `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`. */
export function defaultTranscriptsDir(): string {
  const configDir = process.env['CLAUDE_CONFIG_DIR'] || path.join(os.homedir(), '.claude');
  return path.join(configDir, 'projects');
}

/** Every `.jsonl` file under `dir` (recursively), sorted. A missing folder has none. */
export function listTranscriptFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

// ---------------------------------------------------------------------------
// Shell words
// ---------------------------------------------------------------------------

/** A shell word, or a command separator (`;`, `&&`, `||`, `|`, `&`, newline). */
type ShellToken = { word: string } | { sep: true };

/**
 * Split a shell command into words and separators, undoing quoting: single
 * quotes, double quotes (with `\"`, `\\`, `\$`, `` \` `` escapes), `$'…'`
 * ANSI-C quotes and backslash escapes. Expansions are left as written. Good
 * enough for the commands agents run; not a shell.
 */
export function shellTokens(command: string): ShellToken[] {
  const out: ShellToken[] = [];
  let word = '';
  let inWord = false;
  const flush = (): void => {
    if (inWord) out.push({ word });
    word = '';
    inWord = false;
  };
  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i];
    if (ch === ' ' || ch === '\t') {
      flush();
      i++;
    } else if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
      flush();
      if (out.length === 0 || !('sep' in out[out.length - 1])) out.push({ sep: true });
      i++;
    } else if (ch === '\\') {
      inWord = true;
      if (command[i + 1] === '\n') {
        i += 2; // line continuation
      } else {
        word += command[i + 1] ?? '';
        i += 2;
      }
    } else if (ch === "'") {
      inWord = true;
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? n : end;
      word += command.slice(i + 1, stop);
      i = stop + 1;
    } else if (ch === '$' && command[i + 1] === "'") {
      inWord = true;
      i += 2;
      while (i < n && command[i] !== "'") {
        if (command[i] === '\\' && i + 1 < n) {
          const e = command[i + 1];
          if (e === 'n') word += '\n';
          else if (e === 't') word += '\t';
          else if (e === 'r') word += '\r';
          else if (e === 'x' && /^[0-9a-fA-F]{2}$/.test(command.slice(i + 2, i + 4))) {
            word += String.fromCharCode(parseInt(command.slice(i + 2, i + 4), 16));
            i += 2;
          } else word += e;
          i += 2;
        } else {
          word += command[i];
          i++;
        }
      }
      i++;
    } else if (ch === '"') {
      inWord = true;
      i++;
      while (i < n && command[i] !== '"') {
        if (command[i] === '\\' && i + 1 < n && '"\\$`\n'.includes(command[i + 1])) {
          if (command[i + 1] !== '\n') word += command[i + 1];
          i += 2;
        } else {
          word += command[i];
          i++;
        }
      }
      i++;
    } else {
      inWord = true;
      word += ch;
      i++;
    }
  }
  flush();
  return out;
}

/** Undo the shell quoting `think recall` puts on its `search:` line. */
export function unquoteSearchLine(text: string): string {
  return shellTokens(text.trim())
    .map((t) => ('word' in t ? t.word : ''))
    .filter((w) => w.length > 0)
    .join(' ');
}

/** How the recall command's options are read: which take a value. */
export interface RecallArgSpec {
  /** Option flags (`--limit`, `-C`) that take a value. */
  valueFlags: ReadonlySet<string>;
}

/**
 * The search text of each `think recall` in a shell command, in order. The
 * search text is the first argument after `recall` that is not an option or
 * an option's value.
 */
export function recallSearchesInCommand(command: string, spec: RecallArgSpec): string[] {
  const tokens = shellTokens(command);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!('word' in t)) continue;
    const isThink = t.word === 'think' || t.word.endsWith('/think');
    const next = tokens[i + 1];
    if (!isThink || !next || !('word' in next) || next.word !== 'recall') continue;
    // Global options may sit between think and recall too, but agents write
    // `think recall …`; only that order is read.
    let search: string | null = null;
    let j = i + 2;
    for (; j < tokens.length; j++) {
      const a = tokens[j];
      if (!('word' in a)) break;
      const w = a.word;
      if (w === '--') {
        const after = tokens[j + 1];
        if (after && 'word' in after && search === null) search = after.word;
        break;
      }
      if (w.startsWith('-') && w.length > 1) {
        if (!w.includes('=') && spec.valueFlags.has(w)) j++;
        continue;
      }
      if (search === null) search = w;
    }
    if (search !== null && search.trim().length > 0) out.push(search);
    i = j;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Recall output
// ---------------------------------------------------------------------------

function unescapeAttr(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
}

const WRAPPER_ID = /<recall-result\b[^>]*?\sid="([^"]*)"/g;

function uniq(ids: string[]): string[] {
  return [...new Set(ids.filter((id) => id.length > 0))];
}

/** Ids in `<recall-result … id="…">` wrappers, in order, without repeats. */
export function wrapperIds(text: string): string[] {
  const ids: string[] = [];
  for (const m of text.matchAll(WRAPPER_ID)) ids.push(unescapeAttr(m[1]));
  return uniq(ids);
}

/** One recall read from a tool's output: the search text (null when the output does not say) and the ids. */
export interface OutputRecall {
  search: string | null;
  ids: string[];
}

function idsFromJsonResults(results: unknown): string[] {
  if (!Array.isArray(results)) return [];
  return uniq(
    results
      .map((r) => (r && typeof r === 'object' ? (r as Record<string, unknown>)['id'] : undefined))
      .filter((id): id is string => typeof id === 'string'),
  );
}

/**
 * The recalls in one tool output. Handles the `--json` response
 * (`{"search", "results"}`, or the bare array older versions printed), the
 * think 4.0 text response (one `search:` line per recall, so a command that
 * ran several recalls splits into several), and older text output (wrappers
 * only, no search line).
 */
export function recallsInOutput(text: string): OutputRecall[] {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const out: OutputRecall[] = [];
    // One JSON document per recall; several recalls print one per line.
    const docs = (() => {
      try {
        return [JSON.parse(trimmed) as unknown];
      } catch {
        return trimmed.split('\n').flatMap((line) => {
          try { return [JSON.parse(line) as unknown]; } catch { return []; }
        });
      }
    })();
    for (const doc of docs) {
      if (Array.isArray(doc)) {
        out.push({ search: null, ids: idsFromJsonResults(doc) });
      } else if (doc && typeof doc === 'object') {
        const o = doc as Record<string, unknown>;
        out.push({
          search: typeof o['search'] === 'string' ? o['search'] : null,
          ids: idsFromJsonResults(o['results']),
        });
      }
    }
    if (out.length > 0) return out;
  }

  const lines = text.split('\n');
  const starts: number[] = [];
  lines.forEach((line, i) => { if (line.startsWith('search: ')) starts.push(i); });
  if (starts.length === 0) return [{ search: null, ids: wrapperIds(text) }];

  const out: OutputRecall[] = [];
  // Text before the first search line (another command's output) is ignored.
  for (let s = 0; s < starts.length; s++) {
    const body = lines.slice(starts[s] + 1, s + 1 < starts.length ? starts[s + 1] : lines.length).join('\n');
    out.push({ search: unquoteSearchLine(lines[starts[s]].slice('search: '.length)), ids: wrapperIds(body) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Transcript walk
// ---------------------------------------------------------------------------

interface ContentBlock {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  text?: unknown;
  tool_use_id?: unknown;
  content?: unknown;
  is_error?: unknown;
}

function blocksOf(entry: Record<string, unknown>): ContentBlock[] | string | null {
  const message = entry['message'];
  if (!message || typeof message !== 'object') return null;
  const content = (message as Record<string, unknown>)['content'];
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b && typeof b === 'object') as ContentBlock[];
  return null;
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && typeof (c as ContentBlock).text === 'string' ? (c as ContentBlock).text as string : ''))
      .join('\n');
  }
  return '';
}

/** The search texts a tool call asked for, or null when it is not a recall. */
function recallCall(block: ContentBlock, spec: RecallArgSpec): string[] | null {
  const input = block.input && typeof block.input === 'object' ? block.input as Record<string, unknown> : {};
  const name = typeof block.name === 'string' ? block.name : '';
  if (/think_recall$/.test(name)) {
    return typeof input['query'] === 'string' && input['query'].trim() ? [input['query']] : [];
  }
  const command = input['command'];
  if (typeof command !== 'string' || !/\bthink\b[\s\S]*\brecall\b/.test(command)) return null;
  const searches = recallSearchesInCommand(command, spec);
  return searches.length > 0 ? searches : null;
}

function cut(text: string): string {
  if (text.length <= FOLLOWED_MAX_CHARS) return text;
  return text.slice(0, FOLLOWED_MAX_CHARS) + '…';
}

/**
 * The recalls in one transcript file, in the order they ran. Records with no
 * ids are left out; the caller checks the ids against the index.
 */
export async function recallsInTranscript(file: string, spec: RecallArgSpec): Promise<TranscriptRecall[]> {
  const calls = new Map<string, string[]>();
  const done: TranscriptRecall[] = [];
  // Recalls still collecting the assistant text that follows them.
  let open: { rec: TranscriptRecall; text: string[] }[] = [];
  const closeOpen = (): void => {
    for (const o of open) {
      o.rec.followed = cut(o.text.join('\n\n').trim());
      done.push(o.rec);
    }
    open = [];
  };

  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    // Most lines are bookkeeping; only user and assistant entries matter.
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object') continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const blocks = blocksOf(entry);
    if (blocks === null) continue;

    if (entry['type'] === 'assistant') {
      if (typeof blocks === 'string') {
        for (const o of open) o.text.push(blocks);
        continue;
      }
      for (const b of blocks) {
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          for (const o of open) o.text.push(b.text);
        } else if (b.type === 'tool_use' && typeof b.id === 'string') {
          const searches = recallCall(b, spec);
          if (searches !== null) calls.set(b.id, searches);
        }
      }
      continue;
    }

    if (entry['type'] !== 'user') continue;
    const results = typeof blocks === 'string' ? [] : blocks.filter((b) => b.type === 'tool_result');
    const isPrompt = results.length === 0 && entry['isMeta'] !== true;
    if (isPrompt) {
      closeOpen();
      continue;
    }
    for (const r of results) {
      const id = typeof r.tool_use_id === 'string' ? r.tool_use_id : '';
      const searches = calls.get(id);
      if (!searches || r.is_error === true) continue;
      calls.delete(id);
      const found = recallsInOutput(toolResultText(r.content));
      // Output without a search line takes the command's search text; when
      // the command ran several recalls and the output cannot be split, the
      // pairing is unknown and the call is skipped.
      const paired = found.every((f) => f.search !== null)
        ? found
        : found.length === 1 && searches.length === 1
          ? [{ search: searches[0], ids: found[0].ids }]
          : [];
      paired.forEach((f, k) => {
        if (f.search === null || !f.search.trim() || f.ids.length === 0) return;
        open.push({
          rec: {
            search: f.search,
            ids: f.ids,
            followed: '',
            session: typeof entry['sessionId'] === 'string' ? entry['sessionId'] : null,
            ts: typeof entry['timestamp'] === 'string' ? entry['timestamp'] : null,
            cwd: typeof entry['cwd'] === 'string' ? entry['cwd'] : null,
            transcript: path.resolve(file),
            toolUseId: paired.length > 1 ? `${id}#${k}` : id,
          },
          text: [],
        });
      });
    }
  }
  closeOpen();
  return done;
}

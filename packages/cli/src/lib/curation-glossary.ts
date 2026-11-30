/**
 * Curation glossary (think-cli#122).
 *
 * An optional, operator-supplied file of `TERM = expansion` lines that gives
 * the LLM curators the real expansions of a team's acronyms, so they stop
 * inventing them. Used by:
 *
 *   - `think serve` terminal-event curation (`THINK_CURATION_GLOSSARY`).
 *     Read once at boot; a set-but-unreadable path stops the proxy at boot.
 *   - write-time compaction in the daemon (`compaction.glossaryPath` in
 *     config, else `THINK_CURATION_GLOSSARY`). Re-read when the file's mtime
 *     or size changes; an unreadable file logs one warning and compaction
 *     continues without it.
 *
 * Only the entries whose TERM appears in the text being curated are sent
 * (whole-word, case-sensitive), so the prompt does not grow with the file.
 * The block is wrapped with `wrapData`, which escapes `<data` / `</data` so
 * glossary text cannot close the block or open a fake one.
 */

import fs from 'node:fs';
import { wrapData } from './sanitize.js';

export const ENV_CURATION_GLOSSARY = 'THINK_CURATION_GLOSSARY';

/** Largest glossary file accepted, in bytes. A bigger file is an error. */
export const MAX_GLOSSARY_BYTES = 64 * 1024;
/** Entries kept from one file; later entries are skipped and reported. */
export const MAX_GLOSSARY_ENTRIES = 500;
/** Longest line accepted, in characters; longer lines are skipped and reported. */
export const MAX_GLOSSARY_LINE_CHARS = 200;

/** `wrapData` source label for the glossary block. */
export const GLOSSARY_DATA_LABEL = 'glossary';

export interface GlossaryEntry {
  term: string;
  expansion: string;
}

export interface SkippedGlossaryLine {
  /** 1-based line number in the file. */
  line: number;
  reason: string;
}

export interface ParsedGlossary {
  entries: GlossaryEntry[];
  skipped: SkippedGlossaryLine[];
}

export class GlossaryError extends Error {}

// C0 controls (tab included) and DEL/C1. A glossary line is plain text.
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/;

/**
 * Parse glossary text. Blank lines and lines starting with `#` are ignored.
 * Every other line must be `TERM = expansion` (split on the first `=`).
 * Malformed lines are skipped and listed in `skipped`, never thrown on.
 */
export function parseGlossary(text: string): ParsedGlossary {
  const entries: GlossaryEntry[] = [];
  const skipped: SkippedGlossaryLine[] = [];
  const seen = new Set<string>();

  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = i + 1;
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) return;

    if (raw.length > MAX_GLOSSARY_LINE_CHARS) {
      skipped.push({ line, reason: `longer than ${MAX_GLOSSARY_LINE_CHARS} characters` });
      return;
    }
    if (CONTROL_CHARS.test(trimmed)) {
      skipped.push({ line, reason: 'contains control characters' });
      return;
    }
    const eq = trimmed.indexOf('=');
    if (eq < 0) {
      skipped.push({ line, reason: 'no "=" separator' });
      return;
    }
    const term = trimmed.slice(0, eq).trim();
    const expansion = trimmed.slice(eq + 1).trim();
    if (term === '' || expansion === '') {
      skipped.push({ line, reason: 'empty term or expansion' });
      return;
    }
    if (seen.has(term)) {
      skipped.push({ line, reason: `duplicate term "${term}" (first definition kept)` });
      return;
    }
    if (entries.length >= MAX_GLOSSARY_ENTRIES) {
      skipped.push({ line, reason: `over the ${MAX_GLOSSARY_ENTRIES}-entry limit` });
      return;
    }
    seen.add(term);
    entries.push({ term, expansion });
  });

  return { entries, skipped };
}

/**
 * Read and parse a glossary file. Throws `GlossaryError` when the path is
 * missing, not a regular file, unreadable, or over `MAX_GLOSSARY_BYTES`.
 * Malformed lines do not throw; they come back in `skipped`.
 */
export function loadGlossaryFile(filePath: string): ParsedGlossary {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    throw new GlossaryError(`cannot read ${filePath}: ${describeFsError(err)}`);
  }
  if (!stat.isFile()) {
    throw new GlossaryError(`cannot read ${filePath}: not a regular file`);
  }
  if (stat.size > MAX_GLOSSARY_BYTES) {
    throw new GlossaryError(
      `${filePath} is ${stat.size} bytes; the limit is ${MAX_GLOSSARY_BYTES}`,
    );
  }
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new GlossaryError(`cannot read ${filePath}: ${describeFsError(err)}`);
  }
  // Re-check after reading in case the file grew between stat and read.
  if (Buffer.byteLength(text, 'utf8') > MAX_GLOSSARY_BYTES) {
    throw new GlossaryError(`${filePath} is larger than the ${MAX_GLOSSARY_BYTES}-byte limit`);
  }
  return parseGlossary(text);
}

function describeFsError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return 'no such file';
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
  if (code === 'EISDIR') return 'not a regular file';
  return err instanceof Error ? err.message : String(err);
}

/** One-line summary of skipped lines, for a single log message at load. */
export function describeSkippedLines(skipped: SkippedGlossaryLine[]): string {
  const shown = skipped.slice(0, 10).map((s) => `line ${s.line} (${s.reason})`);
  const more = skipped.length > shown.length ? `, and ${skipped.length - shown.length} more` : '';
  return `skipped ${skipped.length} glossary line${skipped.length === 1 ? '' : 's'}: ${shown.join(', ')}${more}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The entries whose TERM appears in any of `texts` as a whole word,
 * case-sensitively. "Whole word" means the characters on either side of the
 * match are not letters, digits or `_`, so `ECP` matches "the ECP rollout"
 * and "ECP-12" but not "ECPS" or "ecp".
 */
export function matchGlossary(entries: readonly GlossaryEntry[], texts: readonly string[]): GlossaryEntry[] {
  if (entries.length === 0) return [];
  const haystack = texts.filter((t) => t.length > 0).join('\n');
  if (haystack === '') return [];
  return entries.filter((e) =>
    new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(e.term)}(?![\\p{L}\\p{N}_])`, 'u').test(haystack),
  );
}

/**
 * Render entries as a delimited `<data source="glossary">` block, one
 * `TERM = expansion` per line. `wrapData` escapes any `<data` / `</data` in
 * the text so a glossary line cannot end the block early.
 */
export function formatGlossaryBlock(entries: readonly GlossaryEntry[]): string {
  return wrapData(GLOSSARY_DATA_LABEL, entries.map((e) => `${e.term} = ${e.expansion}`).join('\n'));
}

// ---------------------------------------------------------------------------
// think serve: THINK_CURATION_GLOSSARY, read once at boot
// ---------------------------------------------------------------------------

interface ServeGlossaryCache {
  path: string;
  glossary: ParsedGlossary;
}

let serveCache: ServeGlossaryCache | null = null;

/**
 * Read `THINK_CURATION_GLOSSARY` for `think serve`. Returns `null` when the
 * variable is unset or blank. A set path that cannot be read, or a file over
 * the size cap, THROWS a `GlossaryError` naming the variable, so the proxy
 * stops at boot rather than curating without the glossary. The result is
 * cached by path; the file is not re-read while the path stays the same.
 */
export function loadServeGlossary(env: NodeJS.ProcessEnv = process.env): ParsedGlossary | null {
  const raw = env[ENV_CURATION_GLOSSARY];
  if (raw === undefined || raw.trim() === '') {
    serveCache = null;
    return null;
  }
  const filePath = raw.trim();
  if (serveCache && serveCache.path === filePath) return serveCache.glossary;
  let glossary: ParsedGlossary;
  try {
    glossary = loadGlossaryFile(filePath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new GlossaryError(`${ENV_CURATION_GLOSSARY}: ${message}`);
  }
  serveCache = { path: filePath, glossary };
  return glossary;
}

/** Entries for terminal-event curation: the boot-time cache, or `[]` when unset. */
export function getServeGlossaryEntries(env: NodeJS.ProcessEnv = process.env): GlossaryEntry[] {
  return loadServeGlossary(env)?.entries ?? [];
}

// ---------------------------------------------------------------------------
// Daemon compaction: compaction.glossaryPath, else THINK_CURATION_GLOSSARY
// ---------------------------------------------------------------------------

interface CompactionGlossaryCache {
  path: string;
  mtimeMs: number;
  size: number;
  entries: GlossaryEntry[];
}

let compactionCache: CompactionGlossaryCache | null = null;
let lastCompactionWarning: string | null = null;

/**
 * Glossary entries for write-time compaction. `configPath` is
 * `compaction.glossaryPath`; when it is absent, `THINK_CURATION_GLOSSARY`
 * is used. The file is re-read when its mtime or size changes.
 *
 * Never throws: an unreadable or oversized file calls `warn` once (per
 * distinct problem) and returns `[]`, because the daemon runs unattended
 * and compaction must keep working. Skipped lines are reported through
 * `warn` once per load.
 */
export function getCompactionGlossaryEntries(
  configPath: string | undefined,
  warn: (msg: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): GlossaryEntry[] {
  const fromConfig = typeof configPath === 'string' && configPath.trim() !== '';
  const raw = fromConfig ? configPath : env[ENV_CURATION_GLOSSARY];
  if (raw === undefined || raw.trim() === '') {
    compactionCache = null;
    return [];
  }
  const filePath = raw.trim();
  const source = fromConfig ? 'compaction.glossaryPath' : ENV_CURATION_GLOSSARY;

  const fail = (message: string): GlossaryEntry[] => {
    compactionCache = null;
    const text = `${source}: ${message}; compacting without a glossary`;
    if (text !== lastCompactionWarning) {
      lastCompactionWarning = text;
      warn(text);
    }
    return [];
  };

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    return fail(`cannot read ${filePath}: ${describeFsError(err)}`);
  }
  if (
    compactionCache &&
    compactionCache.path === filePath &&
    compactionCache.mtimeMs === stat.mtimeMs &&
    compactionCache.size === stat.size
  ) {
    return compactionCache.entries;
  }

  let glossary: ParsedGlossary;
  try {
    glossary = loadGlossaryFile(filePath);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
  lastCompactionWarning = null;
  if (glossary.skipped.length > 0) warn(`${source}: ${describeSkippedLines(glossary.skipped)}`);
  compactionCache = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, entries: glossary.entries };
  return glossary.entries;
}

/** @internal Reset the module caches between tests. */
export function _resetGlossaryCachesForTests(): void {
  serveCache = null;
  compactionCache = null;
  lastCompactionWarning = null;
}

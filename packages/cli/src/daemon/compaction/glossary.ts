/**
 * Curation glossary for write-time compaction (think-cli#122):
 * `compaction.glossaryPath` in config, else `THINK_CURATION_GLOSSARY`.
 *
 * Kept beside the rest of compaction so `lib/curation-glossary.ts` holds only
 * the file format and `think serve`'s boot-time loader. This module reads the
 * file with that module's parser; nothing in `lib/` calls back into here.
 */

import fs from 'node:fs';
import {
  ENV_CURATION_GLOSSARY,
  describeSkippedLines,
  loadGlossaryFile,
  type GlossaryEntry,
  type ParsedGlossary,
} from '../../lib/curation-glossary.js';

interface CompactionGlossaryCache {
  path: string;
  mtimeMs: number;
  size: number;
  entries: GlossaryEntry[];
}

let compactionCache: CompactionGlossaryCache | null = null;
let lastCompactionWarning: string | null = null;

function describeStatError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return 'no such file';
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
  return err instanceof Error ? err.message : String(err);
}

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
    return fail(`cannot read ${filePath}: ${describeStatError(err)}`);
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

/** @internal Reset the compaction glossary cache between tests. */
export function _resetCompactionGlossaryCacheForTests(): void {
  compactionCache = null;
  lastCompactionWarning = null;
}

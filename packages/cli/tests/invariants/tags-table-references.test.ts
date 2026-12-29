/**
 * Invariant: the `tags` table (migration v24, think 4.0) is touched only
 * through `db/tag-queries.ts` — AGT-2836.
 *
 * Tags are local only and never leave the machine (D-31), and `think recall`
 * never writes them (D-3). Since 4.0.0-rc.8 recall may read them, to order its
 * matches when `recall.tagBoost` is set. Three checks enforce that:
 *
 *   1. SQL that reads or writes `tags` (`FROM tags`, `JOIN tags`,
 *      `INTO tags`, `UPDATE tags`) appears only in `db/engrams.ts` (the
 *      schema) and `db/tag-queries.ts` (the one module that queries it).
 *      Commands that need tags (`think tag`, `think about`, clearing tags)
 *      import from `db/tag-queries.ts`; this allow-list should not grow.
 *   2. No sync, push, pull or L1-writing module, and not the recall command,
 *      imports `db/tag-queries` — so tags cannot reach a cortex line
 *      indirectly.
 *   3. The recall handler imports `listTags` from it and nothing else, so
 *      recall can read tags and cannot write them.
 *
 * Comments are stripped before scanning, so prose mentions are not hits.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, readdirSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, relative, extname, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const CLI_SRC = fileURLToPath(new URL('../../src', import.meta.url));

/** The only files allowed to contain SQL against the `tags` table. */
const ALLOWED_TAG_SQL = ['db/engrams.ts', 'db/tag-queries.ts'];

/**
 * Modules that sync, push, pull, write L1 lines or rebuild the index from L1,
 * and the recall command. None of them may import the tag queries. A path
 * ending in `/` covers the whole directory. The recall handler is checked
 * separately: it may read tags (RECALL_HANDLER).
 */
const NO_TAG_IMPORT = [
  'sync/',
  'daemon/sync-handler.ts',
  'daemon/pull-loop.ts',
  'daemon/push-debouncer.ts',
  'daemon/outbox-index.ts',
  'commands/recall.ts',
  'commands/reindex.ts',
  'commands/pull.ts',
  'commands/export.ts',
];

/** The recall handler: allowed to read tags through `listTags`, and only that. */
const RECALL_HANDLER = 'daemon/recall.ts';

const SQL_PATTERNS: RegExp[] = [
  /\bFROM\s+tags\b/i,
  /\bJOIN\s+tags\b/i,
  /\bINTO\s+tags\b/i,
  /\bUPDATE\s+tags\b/i,
];

const IMPORT_PATTERN = /\bfrom\s+['"][^'"]*\/tag-queries(\.js)?['"]|import\(\s*['"][^'"]*\/tag-queries(\.js)?['"]\s*\)/;

interface Hit {
  file: string;
  line: number;
  text: string;
}

function stripComments(source: string): string {
  let out = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  out = out.replace(/\/\/.*$/gm, (m) => ' '.repeat(m.length));
  return out;
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && extname(entry.name) === '.ts' && !/\.(test|spec)\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function scan(root: string, include: (rel: string) => boolean, patterns: RegExp[]): Hit[] {
  const hits: Hit[] = [];
  for (const file of listTsFiles(root)) {
    const rel = relative(root, file).split(sep).join('/');
    if (!include(rel)) continue;
    const raw = readFileSync(file, 'utf8');
    const rawLines = raw.split('\n');
    stripComments(raw).split('\n').forEach((line, idx) => {
      if (patterns.some((re) => re.test(line))) {
        hits.push({ file: rel, line: idx + 1, text: rawLines[idx].trim() });
      }
    });
  }
  return hits;
}

function scanTagSql(root: string): Hit[] {
  return scan(root, (rel) => !ALLOWED_TAG_SQL.includes(rel), SQL_PATTERNS);
}

function scanTagImports(root: string): Hit[] {
  const banned = (rel: string) =>
    NO_TAG_IMPORT.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p));
  return scan(root, banned, [IMPORT_PATTERN]);
}

function formatHits(hits: Hit[]): string {
  return hits.map((h) => `  ${h.file}:${h.line}: ${h.text}`).join('\n');
}

describe('the tags table stays local, and recall only reads it (AGT-2836)', () => {
  it('scans real source files', () => {
    expect(existsSync(CLI_SRC)).toBe(true);
    expect(listTsFiles(CLI_SRC).length).toBeGreaterThan(0);
    // The listed modules exist, so the import ban is not vacuous.
    for (const p of NO_TAG_IMPORT) expect(existsSync(join(CLI_SRC, p)), p).toBe(true);
  });

  it('no SQL against tags outside db/engrams.ts and db/tag-queries.ts', () => {
    const hits = scanTagSql(CLI_SRC);
    expect(hits, hits.length ? `tags SQL outside the allow-list:\n${formatHits(hits)}` : undefined).toEqual([]);
  });

  it('no sync, L1 or reindex module, and not the recall command, imports db/tag-queries', () => {
    const hits = scanTagImports(CLI_SRC);
    expect(hits, hits.length ? `banned tag-queries import:\n${formatHits(hits)}` : undefined).toEqual([]);
  });

  it('the recall handler imports only listTags from db/tag-queries', () => {
    const source = readFileSync(join(CLI_SRC, RECALL_HANDLER), 'utf8');
    const imports = [...source.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"][^'"]*\/tag-queries(?:\.js)?['"]/g)]
      .flatMap((m) => m[1].split(',').map((name) => name.trim()).filter(Boolean));
    expect(imports).toEqual(['listTags']);
    // No other way in: no namespace, default or dynamic import of the module.
    expect(source).not.toMatch(/import\s+\*\s+as\s+\w+\s+from\s*['"][^'"]*\/tag-queries/);
    expect(source).not.toMatch(/import\s+\w+\s+from\s*['"][^'"]*\/tag-queries/);
    expect(source).not.toMatch(/import\(\s*['"][^'"]*\/tag-queries/);
  });
});

describe('the scanners catch a reintroduction', () => {
  let scratch: string | undefined;
  afterEach(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  it('reports planted tags SQL and a planted import, ignores comments and allowed files', () => {
    scratch = mkdtempSync(join(tmpdir(), 'think-agt2836-scan-'));
    mkdirSync(join(scratch, 'sync'), { recursive: true });
    mkdirSync(join(scratch, 'db'), { recursive: true });
    writeFileSync(
      join(scratch, 'sync', 'sneaky.ts'),
      [
        "import { insertTag } from '../db/tag-queries.js';",
        '// SELECT * FROM tags in a comment is fine',
        "export const q = 'SELECT memory_id FROM tags';",
        '',
      ].join('\n'),
    );
    writeFileSync(join(scratch, 'db', 'tag-queries.ts'), "export const q = 'INSERT INTO tags (query) VALUES (?)';\n");

    const sql = scanTagSql(scratch);
    expect(sql).toHaveLength(1);
    expect(sql[0]).toMatchObject({ file: 'sync/sneaky.ts', line: 3 });

    const imports = scanTagImports(scratch);
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({ file: 'sync/sneaky.ts', line: 1 });
  });
});

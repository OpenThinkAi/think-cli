/**
 * Tests for AGT-319: think recall --full, --json, --limit flags.
 *
 * All tests run against the FTS path (no daemon). Verifies:
 *  1. --json emits one {search, results} object to stdout with stable null fields (AGT-2840)
 *  2. --limit 3 returns at most 3 entries
 *  3. --limit foo exits with a clear error
 *  4. --limit 0 exits with a clear error
 *  5. --json --full compose correctly
 *  6. --full returns entries including compacted raws in FTS mode
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { recallCommand } from '../../src/commands/recall.js';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';

const CORTEX = 'recall-flags-test';

function makeProgram(): Command {
  const prog = new Command().exitOverride();
  prog.addCommand(recallCommand);
  return prog;
}

function writeConfig(thinkHome: string, activeCortex: string): void {
  const configDir = join(thinkHome, 'config');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({ peerId: 'test-peer', syncPort: 19876, cortex: { active: activeCortex, author: 'tester' } }),
  );
}

describe('think recall flags (AGT-319)', () => {
  let originalHome: string | undefined;
  let originalNoEmbed: string | undefined;
  let tmpHome: string;
  let stdoutWriteSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    originalNoEmbed = process.env.THINK_NO_EMBED;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-agt319-'));
    process.env.THINK_HOME = tmpHome;
    // Force FTS path across every test in this file, matching the docstring
    // intent ("All tests run against the FTS path (no daemon)"). Without this,
    // any test whose `parseAsync` call omits the explicit `--no-embed` flag
    // would trigger connectDaemon → spawn a real daemon in tmpHome, which is
    // then orphaned when afterEach deletes the temp dir.
    process.env.THINK_NO_EMBED = '1';
    closeAllCortexDbs();
    writeConfig(tmpHome, CORTEX);
    getCortexDb(CORTEX);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stdoutWriteSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    closeAllCortexDbs();
    // Defensive belt-and-braces: if a daemon was somehow spawned in tmpHome
    // (e.g. a future test sets THINK_NO_EMBED=0 to exercise the daemon path
    // and forgets to clean up), kill it before deleting the dir so the
    // process doesn't orphan.
    const pidPath = join(tmpHome, 'daemon.pid');
    if (existsSync(pidPath)) {
      try {
        const pid = parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
        if (Number.isFinite(pid) && pid > 0) {
          try { process.kill(pid, 'SIGTERM'); } catch { /* already dead */ }
        }
      } catch { /* unreadable pid file — nothing to do */ }
    }
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    if (originalNoEmbed === undefined) delete process.env.THINK_NO_EMBED;
    else process.env.THINK_NO_EMBED = originalNoEmbed;
    rmSync(tmpHome, { recursive: true, force: true });
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  it('--json emits one object holding the search text and the results (AGT-2840)', async () => {
    insertMemory(CORTEX, { ts: '2026-05-01T00:00:00.000Z', author: 'tester', content: 'json output test memory' });
    closeAllCortexDbs();

    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--json', 'json output test']);

    expect(stdoutWriteSpy).toHaveBeenCalled();
    const written = stdoutWriteSpy.mock.calls.flat().join('');
    const parsed = JSON.parse(written.trim()) as { search: unknown; results: unknown };
    expect(Object.keys(parsed).sort()).toEqual(['results', 'search']);
    expect(parsed.search).toBe('json output test');
    expect(Array.isArray(parsed.results)).toBe(true);
    expect((parsed.results as unknown[]).length).toBeGreaterThan(0);
  });

  it('--json with no match still carries the search text, with an empty results list', async () => {
    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--json', 'zzz nothing matches this']);

    const written = stdoutWriteSpy.mock.calls.flat().join('');
    expect(JSON.parse(written.trim())).toEqual({ search: 'zzz nothing matches this', results: [] });
  });

  it('--json entries have all required fields with stable null values', async () => {
    insertMemory(CORTEX, { ts: '2026-05-01T00:00:00.000Z', author: 'tester', content: 'stable schema memory' });
    closeAllCortexDbs();

    // --no-embed forces the FTS fallback path so this test exercises the
    // FTS-shape JSON schema (similarity / activity_seq null) regardless of
    // whether a daemon happens to be running in the test environment.
    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--json', '--no-embed', 'stable schema']);

    const written = stdoutWriteSpy.mock.calls.flat().join('');
    const parsed = (JSON.parse(written.trim()) as { results: Record<string, unknown>[] }).results;
    expect(parsed.length).toBeGreaterThan(0);
    const entry = parsed[0];
    expect(Object.keys(entry).sort()).toEqual(
      ['activity_seq', 'compacted_from', 'content', 'cortex', 'id', 'kind', 'similarity', 'supersedes', 'topics', 'ts'],
    );
    expect(entry).toHaveProperty('id');
    expect(entry).toHaveProperty('ts');
    expect(entry).toHaveProperty('cortex', CORTEX);
    expect(entry).toHaveProperty('kind');
    expect(entry).toHaveProperty('content');
    expect(entry).toHaveProperty('topics');
    expect(entry).toHaveProperty('supersedes', null);
    expect(entry).toHaveProperty('compacted_from', null);
    expect(entry).toHaveProperty('similarity', null);
    expect(entry).toHaveProperty('activity_seq', null);
  });

  it('--limit 3 returns at most 3 entries in JSON mode', async () => {
    for (let i = 0; i < 10; i++) {
      insertMemory(CORTEX, {
        ts: `2026-05-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
        author: 'tester',
        content: `limit test memory number ${i}`,
      });
    }
    closeAllCortexDbs();

    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--json', '--limit', '3', 'limit test memory']);

    const written = stdoutWriteSpy.mock.calls.flat().join('');
    const parsed = (JSON.parse(written.trim()) as { results: unknown[] }).results;
    expect(parsed.length).toBeLessThanOrEqual(3);
  });

  it('--limit foo exits non-zero with clear error', async () => {
    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--limit', 'foo', 'some query']);

    expect(process.exitCode).toBe(1);
    const errOutput = (console.error as ReturnType<typeof vi.fn>).mock.calls.flat().join(' ');
    expect(errOutput).toMatch(/--limit must be a positive integer/);
    expect(errOutput).toContain("'foo'");
  });

  it('--limit 0 exits non-zero with clear error', async () => {
    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--limit', '0', 'some query']);

    expect(process.exitCode).toBe(1);
    const errOutput = (console.error as ReturnType<typeof vi.fn>).mock.calls.flat().join(' ');
    expect(errOutput).toMatch(/--limit must be a positive integer/);
  });

  it('--json --full emits the JSON object without error', async () => {
    insertMemory(CORTEX, { ts: '2026-05-01T00:00:00.000Z', author: 'tester', content: 'full json compose test' });
    closeAllCortexDbs();

    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--json', '--full', 'full json compose']);

    const written = stdoutWriteSpy.mock.calls.flat().join('');
    const parsed = JSON.parse(written.trim()) as { search: string; results: unknown };
    expect(parsed.search).toBe('full json compose');
    expect(Array.isArray(parsed.results)).toBe(true);
  });

  it('--full returns both raw and compacted entries in FTS mode', async () => {
    const db = getCortexDb(CORTEX);

    const rawEntry = insertMemory(CORTEX, {
      ts: '2026-01-01T00:00:00.000Z',
      author: 'tester',
      content: 'compaction full test raw entry',
    });
    db.prepare("UPDATE memories SET kind = 'memory' WHERE id = ?").run(rawEntry.id);

    const compactedEntry = insertMemory(CORTEX, {
      ts: '2026-01-02T00:00:00.000Z',
      author: 'tester',
      content: 'compaction full test compacted entry',
    });
    db.prepare("UPDATE memories SET kind = 'memory' WHERE id = ?").run(compactedEntry.id);

    db.prepare('INSERT INTO compaction_links (raw_id, compacted_id) VALUES (?, ?)').run(rawEntry.id, compactedEntry.id);
    closeAllCortexDbs();

    // --no-embed pins this test to the FTS path, which is what the assertion
    // below describes ("FTS mode does not apply the compaction filter").
    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--json', '--full', '--no-embed', 'compaction full test']);

    const written = stdoutWriteSpy.mock.calls.flat().join('');
    const parsed = (JSON.parse(written.trim()) as { results: Record<string, unknown>[] }).results;
    // FTS mode does not apply the compaction filter (that is a daemon/vector path concern per AGT-305).
    // Both raw and compacted entries should appear in --full mode.
    expect(parsed.length).toBeGreaterThanOrEqual(2);
    const ids = parsed.map(e => e['id']);
    expect(ids).toContain(rawEntry.id);
    expect(ids).toContain(compactedEntry.id);
  });

  it('--include-superseded is accepted, does nothing, and prints a one-line note (AGT-2855)', async () => {
    insertMemory(CORTEX, { ts: '2026-01-01T00:00:00.000Z', author: 'tester', content: 'include superseded flag test entry' });
    closeAllCortexDbs();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await makeProgram().parseAsync(['node', 'think', 'recall', '--json', 'include superseded flag test']);
    const plain = stdoutWriteSpy.mock.calls.flat().join('');
    expect(warnSpy).not.toHaveBeenCalled();
    stdoutWriteSpy.mockClear();

    await makeProgram().parseAsync(['node', 'think', 'recall', '--json', '--include-superseded', 'include superseded flag test']);
    const flagged = stdoutWriteSpy.mock.calls.flat().join('');

    expect(process.exitCode ?? 0).toBe(0);
    expect(flagged).toBe(plain);
    const notes = warnSpy.mock.calls.map(c => String(c[0]));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/--include-superseded does nothing/);
    expect(notes[0]).not.toContain('\n');
  });

  it('--json --all exits non-zero with clear incompatibility error', async () => {
    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--json', '--all', 'some query']);

    expect(process.exitCode).toBe(1);
    const errOutput = (console.error as ReturnType<typeof vi.fn>).mock.calls.flat().join(' ');
    expect(errOutput).toMatch(/--json.*--all|not compatible/i);
  });

  // ---------------------------------------------------------------------------
  // AGT-464: --for-agent / --no-for-agent / auto-TTY wrapping
  // ---------------------------------------------------------------------------

  it('non-TTY stdout auto-wraps output in <recall-result> tags', async () => {
    insertMemory(CORTEX, { ts: '2026-06-01T00:00:00.000Z', author: 'tester', content: 'agent wrap auto detect test' });
    closeAllCortexDbs();

    // process.stdout.isTTY is falsy in tests (stdout is mocked / piped),
    // so the auto-detect path should engage without any explicit flag.
    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', 'agent wrap auto detect']);

    const logOutput = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join('');
    expect(logOutput).toContain('<recall-result');
    expect(logOutput).toContain('</recall-result>');
  });

  it('--for-agent explicitly wraps output even when isTTY would be true', async () => {
    insertMemory(CORTEX, { ts: '2026-06-01T00:00:00.000Z', author: 'tester', content: 'explicit for-agent flag test' });
    closeAllCortexDbs();

    // Simulate a TTY environment by setting isTTY on the mocked stdout.
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      const prog = makeProgram();
      await prog.parseAsync(['node', 'think', 'recall', '--for-agent', 'explicit for-agent flag']);

      const logOutput = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join('');
      expect(logOutput).toContain('<recall-result');
      expect(logOutput).toContain('</recall-result>');
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: undefined, configurable: true });
    }
  });

  it('--no-for-agent suppresses wrapping even when stdout is non-TTY', async () => {
    insertMemory(CORTEX, { ts: '2026-06-01T00:00:00.000Z', author: 'tester', content: 'no-for-agent suppress wrap test' });
    closeAllCortexDbs();

    // process.stdout.isTTY is falsy in tests — without the flag wrapping
    // would auto-engage. --no-for-agent should suppress it.
    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--no-for-agent', 'no-for-agent suppress wrap']);

    const logOutput = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join('');
    expect(logOutput).not.toContain('<recall-result');
    expect(logOutput).not.toContain('</recall-result>');
  });

  it('--json ignores --for-agent: no <recall-result> wrapping in JSON output', async () => {
    insertMemory(CORTEX, { ts: '2026-06-01T00:00:00.000Z', author: 'tester', content: 'json for-agent compat test' });
    closeAllCortexDbs();

    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--json', '--for-agent', 'json for-agent compat']);

    const written = stdoutWriteSpy.mock.calls.flat().join('');
    // JSON path outputs to stdout.write; should be parseable JSON with no tag wrapper.
    const parsed = JSON.parse(written.trim()) as { results: unknown };
    expect(Array.isArray(parsed.results)).toBe(true);
    // The raw JSON string should not contain recall-result tags.
    expect(written).not.toContain('<recall-result');
  });

  // ---------------------------------------------------------------------------
  // AGT-2839: search text, short ids and the tag line on the keyword-search path
  // ---------------------------------------------------------------------------

  it('keyword-search path: agent output starts with the search text and ends with the tag line', async () => {
    const id = insertMemory(CORTEX, { ts: '2026-06-01T00:00:00.000Z', author: 'tester', content: 'tag line keyword path test' }).id;
    closeAllCortexDbs();

    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--for-agent', 'tag line keyword']);

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().map(String);
    const response = calls[calls.length - 1];
    const lines = response.split('\n');
    expect(lines[0]).toBe('search: "tag line keyword"');
    expect(lines[lines.length - 1]).toBe('tag the memories that had real value: think tag "tag line keyword" <id>...');
    expect(response).toContain(`  ${id.slice(0, 8)}  [memory]  <recall-result`);
    expect(response).toContain(`id="${id}"`);
  });

  it('keyword-search path: plain output starts with the search text and shows a short id', async () => {
    const id = insertMemory(CORTEX, { ts: '2026-06-01T00:00:00.000Z', author: 'tester', content: 'plain short id keyword test' }).id;
    closeAllCortexDbs();

    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--no-for-agent', 'plain short id keyword']);

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().map(String);
    const response = calls[calls.length - 1];
    expect(response.split('\n')[0]).toBe('search: "plain short id keyword"');
    expect(response).toContain(`2026-06-01  ${id.slice(0, 8)}  [memory]  plain short id keyword test`);
    expect(response).not.toContain('think tag');
  });

  it('keyword-search path: no results prints the search text and no tag line', async () => {
    const prog = makeProgram();
    await prog.parseAsync(['node', 'think', 'recall', '--for-agent', 'zzqx nothing matches']);

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().map(String);
    const response = calls[calls.length - 1];
    expect(response.split('\n')[0]).toBe('search: "zzqx nothing matches"');
    expect(response).toContain('note: no entries matched');
    expect(calls.join('\n')).not.toContain('think tag');
  });
});

/**
 * AGT-2840: `think recall --json` on the daemon path prints one object
 * holding the search text and the results; each result keeps the fields the
 * daemon sent, minus the internal `fts_fallback` signal.
 *
 * The daemon client is mocked, so no daemon is spawned and no socket is
 * touched. HOME-free: THINK_HOME points at a temp dir.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';

const CORTEX = 'recall-json-daemon-test';

const daemonEntries: Record<string, unknown>[] = [];
// The params of every daemon call, so a test can check what was asked for.
const daemonCalls: Record<string, unknown>[] = [];
// When set, connecting to the daemon fails, as when it cannot be started.
let daemonDown = false;

vi.mock('../../src/lib/daemon-client.js', () => ({
  connectDaemon: async () => {
    if (daemonDown) throw new Error('daemon down');
    return {
      call: async (_method: string, params: Record<string, unknown>) => {
        daemonCalls.push(params);
        return daemonEntries;
      },
      close: () => {},
    };
  },
}));

const { recallCommand } = await import('../../src/commands/recall.js');
const { NOTE_FTS_FALLBACK } = await import('../../src/daemon/recall.js');
const { getCortexDb, closeAllCortexDbs } = await import('../../src/db/engrams.js');
const { insertMemory } = await import('../../src/db/memory-queries.js');

function makeProgram(): Command {
  const prog = new Command().exitOverride().option('-C, --cortex <name>');
  prog.addCommand(recallCommand);
  return prog;
}

function entry(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    ts: '2026-11-30T00:00:00.000Z',
    cortex: CORTEX,
    kind: 'memory',
    content: `content of ${id}`,
    topics: ['a'],
    supersedes: null,
    compacted_from: null,
    similarity: 0.8,
    score: 0.7,
    activity_seq: 3,
    superseded_by: null,
    superseded_at: null,
    provenance: 'self',
    trustTier: 'trusted',
    ...extra,
  };
}

describe('think recall --json, daemon path (AGT-2840)', () => {
  let originalHome: string | undefined;
  let originalNoEmbed: string | undefined;
  let tmpHome: string;
  let stdoutWriteSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    originalNoEmbed = process.env.THINK_NO_EMBED;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-agt2840-'));
    process.env.THINK_HOME = tmpHome;
    delete process.env.THINK_NO_EMBED;
    closeAllCortexDbs();
    const configDir = join(tmpHome, 'config');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({ peerId: 'test-peer', syncPort: 19876, cortex: { active: CORTEX, author: 'tester' } }),
    );
    getCortexDb(CORTEX);
    daemonEntries.length = 0;
    daemonCalls.length = 0;
    daemonDown = false;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stdoutWriteSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    if (originalNoEmbed === undefined) delete process.env.THINK_NO_EMBED;
    else process.env.THINK_NO_EMBED = originalNoEmbed;
    rmSync(tmpHome, { recursive: true, force: true });
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  it('--kind retro searches memories and says so in one line (AGT-2860)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await makeProgram().parseAsync(['node', 'think', 'recall', '--json', '--no-context', '--kind', 'retro', 'merge checks']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(daemonCalls).toHaveLength(1);
    expect(daemonCalls[0]['kind']).toBe('memory');
    const notes = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/retros are stored as memories since think 4\.0/);
    expect(notes[0]).not.toContain('\n');
  });

  it('prints {search, results}; each result keeps the daemon fields', async () => {
    daemonEntries.push(entry('11111111-aaaa-4bbb-8ccc-000000000001'), entry('22222222-aaaa-4bbb-8ccc-000000000002'));

    await makeProgram().parseAsync(['node', 'think', 'recall', '--json', '--no-context', 'deploy plan']);

    const written = stdoutWriteSpy.mock.calls.flat().join('');
    const parsed = JSON.parse(written.trim()) as { search: string; results: Record<string, unknown>[] };
    expect(Object.keys(parsed).sort()).toEqual(['results', 'search']);
    expect(parsed.search).toBe('deploy plan');
    expect(parsed.results).toEqual(daemonEntries);
  });

  it('drops the internal fts_fallback signal from each result', async () => {
    daemonEntries.push(entry('33333333-aaaa-4bbb-8ccc-000000000003', { fts_fallback: true }));

    await makeProgram().parseAsync(['node', 'think', 'recall', '--json', '--no-context', 'fallback case']);

    const written = stdoutWriteSpy.mock.calls.flat().join('');
    const parsed = JSON.parse(written.trim()) as { search: string; results: Record<string, unknown>[] };
    expect(parsed.search).toBe('fallback case');
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0]).not.toHaveProperty('fts_fallback');
    expect(parsed.results[0]).toHaveProperty('id', '33333333-aaaa-4bbb-8ccc-000000000003');
  });

  it.each([
    ['the daemon fell back', false],
    ['the daemon is unreachable', true],
  ])('%s: the note goes to stderr and stdout holds only JSON', async (_name, down) => {
    daemonDown = down;
    if (!down) daemonEntries.push(entry('44444444-aaaa-4bbb-8ccc-000000000004', { fts_fallback: true }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await makeProgram().parseAsync(['node', 'think', 'recall', '--json', '--no-context', 'fallback note']);

    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.flat()).toEqual([NOTE_FTS_FALLBACK]);
    expect(JSON.parse(stdoutWriteSpy.mock.calls.flat().join(''))).toHaveProperty('search', 'fallback note');
  });

  it('without --json the fallback note stays on stdout', async () => {
    daemonDown = true;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await makeProgram().parseAsync(['node', 'think', 'recall', '--no-context', 'x']);
    expect(logSpy.mock.calls.flat()[0]).toBe(NOTE_FTS_FALLBACK);
  });

  it('no match: the search text with an empty results list', async () => {
    await makeProgram().parseAsync(['node', 'think', 'recall', '--json', '--no-context', 'nothing here']);

    const written = stdoutWriteSpy.mock.calls.flat().join('');
    expect(JSON.parse(written.trim())).toEqual({ search: 'nothing here', results: [] });
  });

  describe('-C <name>', () => {
    const OTHER = 'recall-other-cortex';
    const run = (...args: string[]) =>
      makeProgram().parseAsync(['node', 'think', ...args]);

    it.each([
      ['before the command', ['-C', OTHER, 'recall', '--json', 'plan']],
      ['after the command', ['recall', '--json', 'plan', '-C', OTHER]],
      ['with --scope active', ['recall', '--json', 'plan', '-C', OTHER, '--scope', 'active']],
    ])('searches only that cortex, %s', async (_name, args) => {
      getCortexDb(OTHER);
      await run(...args);
      expect(daemonCalls).toHaveLength(1);
      expect(daemonCalls[0]).toMatchObject({ cortex: OTHER, scope: 'active' });
    });

    it('searches that cortex on the keyword path', async () => {
      insertMemory(CORTEX, { ts: '2026-01-01T00:00:00Z', author: 't', content: 'mortgage in the active cortex' });
      insertMemory(OTHER, { ts: '2026-01-01T00:00:00Z', author: 't', content: 'mortgage in the other cortex' });
      await run('recall', '--json', '--no-embed', 'mortgage', '-C', OTHER);
      const { results } = JSON.parse(stdoutWriteSpy.mock.calls.flat().join('')) as { results: { content: string }[] };
      expect(results.map((r) => r.content)).toEqual(['mortgage in the other cortex']);
    });

    it.each([
      ['an unknown cortex', ['-C', 'no-such-cortex'], /no cortex named 'no-such-cortex'/],
      ['an invalid name', ['-C', '../x'], /no cortex named/],
      ['--scope all', ['-C', CORTEX, '--scope', 'all'], /use one or the other/],
    ])('fails on %s without searching', async (_name, args, message) => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      await run('recall', 'plan', ...args);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join(' ')).toMatch(message);
      expect(daemonCalls).toHaveLength(0);
    });
  });
});

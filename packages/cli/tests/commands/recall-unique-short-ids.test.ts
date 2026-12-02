/**
 * AGT-2870: the short ids `think recall` prints are unique across every
 * cortex `think tag` resolves against, not only within the result set.
 *
 * Reproduces the AGT-2843 smoke failure: two memories written close together
 * share their first eight id characters, only one is in the recall results,
 * and passing the printed id to `think tag` used to be refused as ambiguous.
 * Covers the daemon path (client mocked: no daemon, no socket) and the
 * keyword-search path (`--no-embed`). HOME-free: THINK_HOME is a temp dir.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';

const A = 'unique-sid-a';
const B = 'unique-sid-b';

const daemonEntries: Record<string, unknown>[] = [];

vi.mock('../../src/lib/daemon-client.js', () => ({
  connectDaemon: async () => ({
    call: async () => daemonEntries,
    close: () => {},
  }),
}));

const { recallCommand } = await import('../../src/commands/recall.js');
const { getCortexDb, closeAllCortexDbs } = await import('../../src/db/engrams.js');
const { insertMemory, tombstoneMemory, findLiveMemoryIdNeighbours } = await import('../../src/db/memory-queries.js');
const { handleTag } = await import('../../src/daemon/tag-handler.js');
const embedModule = await import('../../src/lib/embed.js');
const gitModule = await import('../../src/lib/git.js');

// Same first eight characters (uuidv7: written within the same minute).
const HIT = '019ad7e2-4a10-7000-8000-000000000001';
const NEAR = '019ad7e2-4b20-7000-8000-000000000002';

function memory(cortex: string, id: string, content: string): void {
  insertMemory(cortex, { id, ts: '2026-11-30T00:00:00Z', author: 'test', content });
}

function makeProgram(): Command {
  const prog = new Command().exitOverride();
  prog.addCommand(recallCommand);
  return prog;
}

function daemonEntry(id: string, cortex: string, content: string): Record<string, unknown> {
  return {
    id, ts: '2026-11-30T00:00:00.000Z', cortex, kind: 'memory', content, topics: [],
    supersedes: null, compacted_from: null, similarity: 0.8, score: 0.7, activity_seq: 1,
    superseded_by: null, superseded_at: null, provenance: 'self', trustTier: 'trusted',
  };
}

/** The short id printed on the line for `content`. */
function printedId(output: string, content: string): string {
  const line = output.split('\n').find(l => l.includes(content));
  expect(line, `no line for ${content} in:\n${output}`).toBeDefined();
  const m = /^\d{4}-\d{2}-\d{2} {2}([0-9A-Za-z-]+) {2}/.exec(line!);
  expect(m).not.toBeNull();
  return m![1];
}

function tagCount(cortex: string): number {
  return (getCortexDb(cortex).prepare('SELECT COUNT(*) AS n FROM tags').get() as { n: number }).n;
}

describe('recall short ids are unique across the cortexes think tag searches (AGT-2870)', () => {
  let originalHome: string | undefined;
  let originalNoEmbed: string | undefined;
  let tmpHome: string;
  let out: string[];

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    originalNoEmbed = process.env.THINK_NO_EMBED;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-agt2870-'));
    process.env.THINK_HOME = tmpHome;
    delete process.env.THINK_NO_EMBED;
    closeAllCortexDbs();
    const configDir = join(tmpHome, 'config');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({ peerId: 'test-peer', syncPort: 19876, cortex: { active: A, author: 'tester' } }),
    );
    getCortexDb(A);
    getCortexDb(B);
    daemonEntries.length = 0;
    vi.spyOn(gitModule, 'listLocalBranches').mockReturnValue([A, B]);
    vi.spyOn(embedModule, 'default').mockResolvedValue(new Float32Array([0.6, 0.8, 0]));
    out = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    if (originalNoEmbed === undefined) delete process.env.THINK_NO_EMBED;
    else process.env.THINK_NO_EMBED = originalNoEmbed;
    rmSync(tmpHome, { recursive: true, force: true });
    process.exitCode = 0;
  });

  it('daemon path: the printed id is longer than 8 and think tag accepts it (AC1, AC4, AC5)', async () => {
    memory(A, HIT, 'zebra deploy pipeline');
    memory(A, NEAR, 'unrelated note');
    daemonEntries.push(daemonEntry(HIT, A, 'zebra deploy pipeline'));

    await makeProgram().parseAsync(['node', 'think', 'recall', '--no-context', '--for-agent', 'zebra deploy']);
    const sid = printedId(out.join(''), 'zebra deploy pipeline');

    expect(sid.length).toBeGreaterThan(8);
    expect(HIT.startsWith(sid)).toBe(true);
    expect(NEAR.startsWith(sid)).toBe(false);
    // Recall wrote no tag (D-3).
    expect(tagCount(A)).toBe(0);

    const result = await handleTag({ query: 'zebra deploy', ids: [sid] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.tagged.map(t => t.id)).toEqual([HIT]);
  });

  it('keyword-search path: a neighbour in another cortex lengthens the id too (AC1, AC4, AC5)', async () => {
    memory(A, HIT, 'zebra deploy pipeline');
    memory(B, NEAR, 'unrelated note');

    await makeProgram().parseAsync(['node', 'think', 'recall', '--no-context', '--no-embed', '--no-for-agent', 'zebra']);
    const sid = printedId(out.join('\n'), 'zebra deploy pipeline');

    expect(sid.length).toBeGreaterThan(8);
    expect(NEAR.startsWith(sid)).toBe(false);
    expect(tagCount(A)).toBe(0);
    expect(tagCount(B)).toBe(0);

    const result = await handleTag({ query: 'zebra', ids: [sid] });
    expect(result.ok).toBe(true);
  });

  it('keeps eight characters when no other live memory shares them (AC2)', async () => {
    memory(A, HIT, 'zebra deploy pipeline');
    memory(A, NEAR, 'unrelated note');
    tombstoneMemory(A, NEAR);
    daemonEntries.push(daemonEntry(HIT, A, 'zebra deploy pipeline'));

    await makeProgram().parseAsync(['node', 'think', 'recall', '--no-context', '--no-for-agent', 'zebra deploy']);
    expect(printedId(out.join(''), 'zebra deploy pipeline')).toBe('019ad7e2');
  });
});

describe('findLiveMemoryIdNeighbours (AGT-2870)', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-agt2870-n-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
  });

  afterEach(() => {
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('returns the nearest live id on each side, skipping deleted ones and the id itself', () => {
    const ids = ['0001', '0002', '0003', '0004', '0005'].map(n => `019ad7e2-${n}-7000-8000-000000000000`);
    for (const id of ids) memory(A, id, `m ${id}`);
    tombstoneMemory(A, ids[1]);
    expect(findLiveMemoryIdNeighbours(A, ids[2])).toEqual([ids[0], ids[3]]);
    expect(findLiveMemoryIdNeighbours(A, ids[4])).toEqual([ids[3]]);
    expect(findLiveMemoryIdNeighbours(A, ids[0])).toEqual([ids[2]]);
  });
});

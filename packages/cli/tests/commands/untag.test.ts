/**
 * AGT-2844: `think untag` removes tags.
 *
 * AC1 `think untag <id>...` removes every tag on those memories
 * AC2 `--search "<text>"` narrows removal to tags with that exact search text
 * AC3 `--all` removes every tag in the cortex; `--all --source backfill` only the backfilled ones
 * AC4 memories are unchanged by any form of the command
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';
import { insertTag, removeTags, type TagSource } from '../../src/db/tag-queries.js';
import { runUntag } from '../../src/commands/untag.js';
import { buildProgram } from '../../src/program.js';
import * as gitModule from '../../src/lib/git.js';

const A = 'untag-cortex-a';
const B = 'untag-cortex-b';
const VEC = new Float32Array([0.6, 0.8, 0]);

const M1 = '019a0000-1111-7000-8000-000000000001';
const M2 = '019a0000-2222-7000-8000-000000000002';
const M3 = '019b0000-3333-7000-8000-000000000003';

interface TagRow { memory_id: string; query: string; source: string }

function tags(cortex: string): TagRow[] {
  return getCortexDb(cortex)
    .prepare('SELECT memory_id, query, source FROM tags ORDER BY id')
    .all() as unknown as TagRow[];
}

function memories(cortex: string): unknown[] {
  return getCortexDb(cortex).prepare('SELECT * FROM memories ORDER BY id').all();
}

function memory(cortex: string, id: string): void {
  insertMemory(cortex, { id, ts: '2026-11-30T00:00:00Z', author: 'test', content: `memory ${id}` });
}

function tag(cortex: string, memoryId: string, query: string, source: TagSource = 'live'): void {
  insertTag(cortex, { query, embedding: VEC, embeddingModel: 'test-model', memoryId, source });
}

describe('think untag (AGT-2844)', () => {
  let originalHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-untag-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
    vi.spyOn(gitModule, 'listLocalBranches').mockReturnValue([A, B]);
    memory(A, M1);
    memory(A, M2);
    memory(B, M3);
    tag(A, M1, 'auth token rotation');
    tag(A, M1, 'release checklist');
    tag(A, M1, 'old work', 'backfill');
    tag(A, M2, 'auth token rotation');
    tag(A, M2, 'deploy steps', 'backfill');
    tag(B, M3, 'auth token rotation');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('removes every tag on the given memories, leaving others (AC1)', () => {
    const before = memories(A);
    const r = runUntag([M1], {}, A);
    expect(r.ok).toBe(true);
    expect(r.out[0]).toContain('removed 3 tags from 1 memory');
    expect(tags(A)).toEqual([
      { memory_id: M2, query: 'auth token rotation', source: 'live' },
      { memory_id: M2, query: 'deploy steps', source: 'backfill' },
    ]);
    expect(tags(B)).toHaveLength(1);
    expect(memories(A)).toEqual(before); // AC4
  });

  it('accepts shortened, upper-case ids across cortexes', () => {
    const r = runUntag(['019A0000-2', '019b'], {}, A);
    expect(r.ok).toBe(true);
    expect(r.out[0]).toContain('removed 3 tags from 2 memories');
    expect(tags(A).map(t => t.memory_id)).toEqual([M1, M1, M1]);
    expect(tags(B)).toEqual([]);
  });

  it('narrows to tags with that exact search text (AC2)', () => {
    const r = runUntag([M1, M2], { search: 'auth token rotation' }, A);
    expect(r.ok).toBe(true);
    expect(r.out[0]).toContain('removed 2 tags under "auth token rotation" from 2 memories');
    expect(tags(A).map(t => t.query)).toEqual(['release checklist', 'old work', 'deploy steps']);
    // Exact match only: a near search text removes nothing.
    expect(runUntag([M1], { search: 'release' }, A).out[0]).toContain('removed 0 tags');
    expect(tags(A)).toHaveLength(3);
  });

  it('--all removes every tag in the cortex and only that cortex (AC3)', () => {
    const before = memories(A);
    const r = runUntag([], { all: true }, A);
    expect(r.ok).toBe(true);
    expect(r.out[0]).toContain('removed 5 tags');
    expect(tags(A)).toEqual([]);
    expect(tags(B)).toHaveLength(1);
    expect(memories(A)).toEqual(before); // AC4
  });

  it('--all --source backfill removes only the backfilled tags (AC3)', () => {
    const r = runUntag([], { all: true, source: 'backfill' }, A);
    expect(r.ok).toBe(true);
    expect(r.out[0]).toContain('removed 2 backfilled tags in');
    expect(tags(A).every(t => t.source === 'live')).toBe(true);
    expect(tags(A)).toHaveLength(3);
    expect(runUntag([M2], { source: 'live' }, A).out[0]).toContain('removed 1 live tag from 1 memory');
  });

  it('an unknown or ambiguous id fails the whole command and removes nothing', () => {
    const unknown = runUntag([M1, 'ffff'], {}, A);
    expect(unknown.ok).toBe(false);
    expect(unknown.err.join('\n')).toContain("no memory has the id 'ffff'");
    expect(unknown.err.at(-1)).toBe('think untag: nothing was removed.');

    const ambiguous = runUntag(['019a'], {}, A);
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.err.join('\n')).toContain('matches more than one memory');

    const invalid = runUntag(['not an id'], {}, A);
    expect(invalid.ok).toBe(false);
    expect(tags(A)).toHaveLength(5);
    expect(tags(B)).toHaveLength(1);
  });

  it('refuses ids with --all, neither, an empty --search, or no cortex for --all', () => {
    expect(runUntag([M1], { all: true }, A).err[0]).toContain('not both');
    expect(runUntag([], {}, A).err[0]).toContain('or --all');
    expect(runUntag([M1], { search: '  ' }, A).err[0]).toContain('--search text is empty');
    expect(runUntag([], { all: true }, undefined).err[0]).toContain('no active cortex');
    expect(tags(A)).toHaveLength(5);
  });

  it('removeTags with an empty id list removes nothing', () => {
    expect(removeTags(A, [])).toBe(0);
    expect(tags(A)).toHaveLength(5);
  });

  it('runs through the program: -C picks the cortex for --all, --source is limited to live|backfill', async () => {
    const program = buildProgram();
    program.exitOverride();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await program.parseAsync(['node', 'think', '-C', B, 'untag', '--all']);
    expect(log.mock.calls.flat().join('\n')).toContain('removed 1 tag');
    expect(tags(B)).toEqual([]);
    expect(tags(A)).toHaveLength(5);

    const untag = program.commands.find(c => c.name() === 'untag')!;
    untag.exitOverride();
    await expect(
      program.parseAsync(['node', 'think', '-C', A, 'untag', '--all', '--source', 'bogus']),
    ).rejects.toThrow();
    expect(tags(A)).toHaveLength(5);
  });
});

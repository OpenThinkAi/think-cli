/**
 * AGT-2843: `think tag` — the daemon `tag` endpoint and the command surface.
 *
 * AC1 one tag per memory, search text embedded once as a whole
 * AC2 a shortened id that matches one memory is accepted; one that matches
 *     several names them and writes nothing
 * AC3 an unknown id fails the whole command and writes nothing
 * AC4 tagging again under the identical search text updates the time, no new row
 * AC5 the tag is stored in the index of the cortex that holds the memory
 * AC6 there is no option to mark a memory negatively
 *
 * AGT-2866: `think tag --source backfill` writes tags marked as backfilled,
 * and a backfill write never changes a live tag.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory, tombstoneMemory } from '../../src/db/memory-queries.js';
import { handleTag, type TagResult } from '../../src/daemon/tag-handler.js';
import { formatTagResult, daemonErrorLines, oldDaemonBackfillLines, tagCommand } from '../../src/commands/tag.js';
import { DaemonUnavailableError } from '../../src/lib/daemon-client.js';
import { buildProgram } from '../../src/program.js';
import * as embedModule from '../../src/lib/embed.js';
import * as gitModule from '../../src/lib/git.js';

const A = 'tag-cortex-a';
const B = 'tag-cortex-b';
const VEC = new Float32Array([0.6, 0.8, 0]);

interface TagRow { id: number; query: string; memory_id: string; created_at: string; source: string; embedding: Uint8Array; embedding_model: string }

function tags(cortex: string): TagRow[] {
  return getCortexDb(cortex).prepare('SELECT * FROM tags ORDER BY id').all() as unknown as TagRow[];
}

function memory(cortex: string, id: string, content = `memory ${id}`): string {
  insertMemory(cortex, { id, ts: '2026-11-30T00:00:00Z', author: 'test', content });
  return id;
}

describe('think tag — daemon endpoint (AGT-2843)', () => {
  let originalHome: string | undefined;
  let tmpHome: string;
  let embedSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-tag-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
    getCortexDb(A);
    getCortexDb(B);
    vi.spyOn(gitModule, 'listLocalBranches').mockReturnValue([A, B, 'no-index-here']);
    embedSpy = vi.spyOn(embedModule, 'default').mockResolvedValue(VEC);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('writes one tag per memory and embeds the search text once, as a whole (AC1)', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    const m2 = memory(A, '019a0000-2222-7000-8000-000000000002');
    const result = await handleTag({ query: 'auth token rotation', ids: [m1, m2] });

    expect(result.ok).toBe(true);
    expect(embedSpy).toHaveBeenCalledTimes(1);
    expect(embedSpy).toHaveBeenCalledWith('auth token rotation');
    const rows = tags(A);
    expect(rows.map(r => r.memory_id)).toEqual([m1, m2]);
    for (const r of rows) {
      expect(r.query).toBe('auth token rotation');
      expect(r.source).toBe('live');
      expect(r.embedding_model).toBe(embedModule.EMBEDDING_MODEL_NAME);
      expect(Array.from(new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4)))
        .toEqual(Array.from(VEC));
    }
  });

  it('accepts a shortened id that matches exactly one memory (AC2)', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    memory(A, '019b0000-2222-7000-8000-000000000002');
    const result = await handleTag({ query: 'q', ids: ['019a0000'] });
    expect(result).toMatchObject({ ok: true, tagged: [{ cortex: A, id: m1, given: '019a0000', updated: false }] });
    expect(tags(A).map(r => r.memory_id)).toEqual([m1]);
  });

  it('accepts an id typed in upper case', async () => {
    const m1 = memory(A, '019a0000-abcd-7000-8000-000000000001');
    const result = await handleTag({ query: 'q', ids: ['019A0000-ABCD'] });
    expect(result).toMatchObject({ ok: true, tagged: [{ id: m1 }] });
  });

  it('a shortened id that matches several memories names them and writes nothing (AC2)', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    const m2 = memory(B, '019a0000-2222-7000-8000-000000000002');
    const ok = memory(A, '019c0000-3333-7000-8000-000000000003');
    const result = await handleTag({ query: 'q', ids: [ok, '019a0000'] });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.ambiguous).toEqual([{
      given: '019a0000',
      matches: [{ cortex: A, id: m1 }, { cortex: B, id: m2 }],
      more: false,
    }]);
    expect(embedSpy).not.toHaveBeenCalled();
    expect(tags(A)).toEqual([]);
    expect(tags(B)).toEqual([]);

    const { err } = formatTagResult(result);
    const text = err.join('\n');
    expect(text).toContain("'019a0000' matches more than one memory");
    expect(text).toContain(m1);
    expect(text).toContain(m2);
    expect(text).toContain('nothing was tagged');
  });

  it('caps the candidates an ambiguous id lists', async () => {
    for (let i = 0; i < 8; i++) memory(A, `019a0000-0000-7000-8000-00000000000${i}`);
    const result = await handleTag({ query: 'q', ids: ['019a'] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.ambiguous[0].matches).toHaveLength(5);
    expect(result.ambiguous[0].more).toBe(true);
  });

  it('an unknown id fails the whole command and writes nothing (AC3)', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    const result = await handleTag({ query: 'q', ids: [m1, 'deadbeef'] });
    expect(result).toMatchObject({ ok: false, unknown: ['deadbeef'], ambiguous: [], invalid: [] });
    expect(embedSpy).not.toHaveBeenCalled();
    expect(tags(A)).toEqual([]);
    expect(formatTagResult(result).err.join('\n')).toContain("no memory has the id 'deadbeef'");
  });

  it('a deleted memory is unknown', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    tombstoneMemory(A, m1);
    const result = await handleTag({ query: 'q', ids: [m1] });
    expect(result).toMatchObject({ ok: false, unknown: [m1] });
    expect(tags(A)).toEqual([]);
  });

  it('an id with characters outside a UUID is rejected and nothing is written', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    const result = await handleTag({ query: 'q', ids: [m1, "019a%' OR 1=1"] });
    expect(result).toMatchObject({ ok: false, invalid: ["019a%' OR 1=1"] });
    expect(tags(A)).toEqual([]);
  });

  it('tagging again under the identical search text updates the time and adds no row (AC4)', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    await handleTag({ query: 'auth token rotation', ids: [m1] });
    const db = getCortexDb(A);
    db.prepare("UPDATE tags SET created_at = '2000-01-01T00:00:00.000Z'").run();

    const again = await handleTag({ query: 'auth token rotation', ids: ['019a0000'] });
    expect(again).toMatchObject({ ok: true, tagged: [{ id: m1, updated: true }] });
    const rows = tags(A);
    expect(rows).toHaveLength(1);
    expect(rows[0].created_at > '2000-01-01T00:00:00.000Z').toBe(true);

    // A different search text is a different tag.
    await handleTag({ query: 'auth token rotation ', ids: [m1] });
    expect(tags(A)).toHaveLength(2);
  });

  it('the same memory named twice in one command is tagged once', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    const result = await handleTag({ query: 'q', ids: [m1, '019a0000'] });
    expect(result.ok).toBe(true);
    expect(tags(A)).toHaveLength(1);
  });

  it('stores each tag in the index of the cortex that holds the memory (AC5)', async () => {
    const inA = memory(A, '019a0000-1111-7000-8000-000000000001');
    const inB = memory(B, '019b0000-2222-7000-8000-000000000002');
    const result = await handleTag({ query: 'q', ids: [inA, inB] });
    expect(result.ok).toBe(true);
    expect(tags(A).map(r => r.memory_id)).toEqual([inA]);
    expect(tags(B).map(r => r.memory_id)).toEqual([inB]);
  });

  it('does not write when the embedding fails', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    embedSpy.mockRejectedValueOnce(new Error('model unavailable'));
    await expect(handleTag({ query: 'q', ids: [m1] })).rejects.toThrow(/model unavailable/);
    expect(tags(A)).toEqual([]);
  });

  it('writes live tags unless told otherwise', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    const result = await handleTag({ query: 'auth token rotation', ids: [m1] });
    expect(result).toMatchObject({ ok: true, source: 'live' });
    expect(tags(A).map(r => r.source)).toEqual(['live']);
  });

  it('--source backfill writes tags marked as backfilled (AGT-2866 AC2)', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    const inB = memory(B, '019b0000-1111-7000-8000-000000000001');
    const result = await handleTag({ query: 'auth token rotation', ids: [m1, inB], source: 'backfill' });
    expect(result).toMatchObject({ ok: true, source: 'backfill' });
    expect(tags(A).map(r => [r.memory_id, r.source])).toEqual([[m1, 'backfill']]);
    expect(tags(B).map(r => [r.memory_id, r.source])).toEqual([[inB, 'backfill']]);
    expect(formatTagResult(result).out[0]).toBe('tagged 2 memories under "auth token rotation" (backfill)');
  });

  it('running a backfill write again adds no row', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    await handleTag({ query: 'q', ids: [m1], source: 'backfill' });
    const again = await handleTag({ query: 'q', ids: [m1], source: 'backfill' });
    expect(again).toMatchObject({ ok: true, tagged: [{ id: m1, updated: true }] });
    expect(tags(A).map(r => r.source)).toEqual(['backfill']);
  });

  it('a backfill write leaves a live tag exactly as it is', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    const m2 = memory(A, '019a0000-2222-7000-8000-000000000002');
    await handleTag({ query: 'q', ids: [m1] });
    getCortexDb(A).prepare("UPDATE tags SET created_at = '2000-01-01T00:00:00.000Z'").run();

    const result = await handleTag({ query: 'q', ids: [m1, m2], source: 'backfill' });
    expect(result).toMatchObject({
      ok: true,
      tagged: [{ id: m1, updated: false, kept: true }, { id: m2, updated: false }],
    });
    expect(tags(A).map(r => [r.memory_id, r.source, r.created_at.slice(0, 4) === '2000'])).toEqual([
      [m1, 'live', true],
      [m2, 'backfill', false],
    ]);
    const { out } = formatTagResult(result);
    expect(out[0]).toBe('tagged 1 memory under "q" (backfill)');
    expect(out[1]).toContain('left as it is');

    // The same memory under another search text is a new, backfilled tag.
    await handleTag({ query: 'other', ids: [m1], source: 'backfill' });
    expect(tags(A).filter(r => r.memory_id === m1).map(r => r.source)).toEqual(['live', 'backfill']);
  });

  it('a live tag takes over a backfilled one under the identical search text', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    await handleTag({ query: 'q', ids: [m1], source: 'backfill' });
    const result = await handleTag({ query: 'q', ids: [m1] });
    expect(result).toMatchObject({ ok: true, source: 'live', tagged: [{ id: m1, updated: true }] });
    expect(tags(A).map(r => r.source)).toEqual(['live']);
  });

  it('rejects a source that is neither live nor backfill and writes nothing', async () => {
    const m1 = memory(A, '019a0000-1111-7000-8000-000000000001');
    await expect(handleTag({ query: 'q', ids: [m1], source: 'manual' })).rejects.toThrow(/source/);
    expect(tags(A)).toEqual([]);
  });

  it('rejects an empty search text and an empty id list', async () => {
    await expect(handleTag({ query: '  ', ids: ['x'] })).rejects.toThrow(/search text/);
    await expect(handleTag({ query: 'q', ids: [] })).rejects.toThrow(/memory id/);
  });

  it('formats a success with the search text and each memory', () => {
    const result: TagResult = {
      ok: true,
      query: 'auth token rotation',
      source: 'live',
      tagged: [{ cortex: A, id: 'abc', given: 'abc', updated: false }, { cortex: B, id: 'def', given: 'de', updated: true }],
    };
    const { out, err } = formatTagResult(result);
    expect(err).toEqual([]);
    expect(out[0]).toBe('tagged 2 memories under "auth token rotation"');
    expect(out.join('\n')).toContain('time updated');
    expect(out.join('\n')).toContain('de → def');
    expect(out[1]).not.toContain('→');
  });

  it('an older daemon that wrote live tags for a backfill: names the tags it added and how to remove them', () => {
    const lines = oldDaemonBackfillLines("it's here", [
      { cortex: A, id: 'abc', given: 'abc', updated: false },
      { cortex: B, id: 'abc', given: 'abc', updated: false },
      { cortex: A, id: 'def', given: 'def', updated: true }, // was live before this call
    ]);
    expect(lines.join('\n')).toContain('wrote live tags');
    expect(lines).toContain(`  think untag abc --search "it's here"`);
    expect(lines.join('\n')).not.toContain('def');
    expect(lines.at(-1)).toContain('think daemon stop');

    const none = oldDaemonBackfillLines('q', [{ cortex: A, id: 'def', given: 'def', updated: true }]);
    expect(none.join('\n')).toContain('added no tags');
    expect(none.join('\n')).not.toContain('think untag');
  });

  it('explains daemon failures without a doubled prefix', () => {
    const down = daemonErrorLines(new DaemonUnavailableError('daemon failed to start; check /x/daemon.log', '/x/daemon.log'));
    expect(down.join('\n')).toContain('/x/daemon.log');
    expect(down.join('\n')).toContain('think doctor');
    expect(down.join('\n')).not.toContain('daemon start');
    expect(daemonErrorLines(new Error('daemon error [method_not_found]: unknown method: tag'))[0]).toContain('Restart it');
    expect(daemonErrorLines(new Error('daemon error [internal_error]: at most 200 ids per call, got 250')))
      .toEqual(['think tag: at most 200 ids per call, got 250']);
  });
});

describe('think tag — command surface (AGT-2843)', () => {
  it('is registered and takes the search text and one or more ids', () => {
    const cmd = buildProgram().commands.find(c => c.name() === 'tag');
    expect(cmd).toBeDefined();
    const args = tagCommand.registeredArguments;
    expect(args.map(a => [a.name(), a.required, a.variadic])).toEqual([
      ['search-text', true, false],
      ['ids', true, true],
    ]);
  });

  it('has no option to mark a memory negatively (AC6)', () => {
    expect(tagCommand.options.map(o => o.long)).toEqual(['--source']);
  });

  it('--source takes live or backfill and defaults to live (AGT-2866)', () => {
    const source = tagCommand.options.find(o => o.long === '--source');
    expect(source?.argChoices).toEqual(['live', 'backfill']);
    expect(source?.defaultValue).toBe('live');
  });
});

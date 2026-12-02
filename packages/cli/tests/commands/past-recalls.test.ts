/**
 * AGT-2865: `think past-recalls` lists past recalls from Claude Code session
 * transcripts, for the backfill judging pass (D-35).
 *
 * AC1 for each recall an agent ran: the search text, the ids returned, and the assistant text that followed
 * AC2 no model call, no tags written
 * AC3 recalls whose returned ids are no longer in the index are skipped
 * AC4 one record per line
 *
 * Every transcript here is a fixture written under a scratch HOME /
 * CLAUDE_CONFIG_DIR; no real transcript is read.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../src/lib/embed.js', () => ({
  default: () => { throw new Error('past-recalls must not call the embedding model'); },
  EMBEDDING_MODEL_NAME: 'test-model',
}));

import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';
import { collectPastRecalls, recallArgSpec, MEMORY_TEXT_MAX_CHARS } from '../../src/commands/past-recalls.js';
import {
  recallSearchesInCommand,
  recallsInOutput,
  defaultTranscriptsDir,
} from '../../src/lib/transcript-recalls.js';
import { formatRecallResponse, formatRecallJson } from '../../src/lib/recall-format.js';
import type { RecallEntry } from '../../src/daemon/recall.js';
import { buildProgram } from '../../src/program.js';
import * as gitModule from '../../src/lib/git.js';

const A = 'past-recalls-a';
const M1 = '019a0000-1111-7000-8000-000000000001';
const M2 = '019a0000-2222-7000-8000-000000000002';
const FORGOTTEN = '019a0000-3333-7000-8000-000000000003';
const NEVER = '019a0000-4444-7000-8000-000000000004';
const SESSION = '11111111-2222-4333-8444-555555555555';

function entry(id: string, content: string): RecallEntry {
  return {
    id, ts: '2026-11-01T00:00:00Z', kind: 'memory', content, topics: [],
    similarity: 0.9, score: 0.9, cortex: A, provenance: 'self', trustTier: 'trusted',
  } as RecallEntry;
}

/** What an agent's `think recall` printed (non-TTY: the agent-facing form). */
function recallOutput(query: string, ids: string[]): string {
  const entries = ids.map((id) => entry(id, `content of ${id.slice(-4)}`));
  return formatRecallResponse(query, entries, new Set([A]), { forAgent: true });
}

// --- transcript line builders (the shape Claude Code writes) ---------------
let n = 0;
const base = () => ({ sessionId: SESSION, cwd: '/work/repo', timestamp: `2026-11-01T10:00:${String(n++).padStart(2, '0')}Z`, uuid: `u${n}` });
const prompt = (text: string) => ({ ...base(), type: 'user', message: { role: 'user', content: text } });
const toolUse = (id: string, command: string, name = 'Bash') => ({
  ...base(), type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: name === 'Bash' ? { command, description: 'x' } : { query: command } }] },
});
const toolResult = (id: string, content: unknown, isError = false) => ({
  ...base(), type: 'user',
  message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content, is_error: isError }] },
});
const say = (text: string) => ({ ...base(), type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const think = (text: string) => ({ ...base(), type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: text, signature: 's' }] } });

function writeTranscript(file: string, lines: unknown[]): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

describe('transcript parsing (AGT-2865)', () => {
  it('reads the search text from a think recall command', () => {
    const spec = recallArgSpec();
    expect(recallSearchesInCommand('think recall "auth token rotation"', spec)).toEqual(['auth token rotation']);
    expect(recallSearchesInCommand("cd /x && think recall --limit 3 'release checklist' --full", spec)).toEqual(['release checklist']);
    expect(recallSearchesInCommand('think recall --kind=retro deploy\\ steps', spec)).toEqual(['deploy steps']);
    expect(recallSearchesInCommand('THINK_NO_EMBED=1 think recall -C work "a \\"b\\""', spec)).toEqual(['a "b"']);
    expect(recallSearchesInCommand('think recall "one"; think recall "two" 2>&1', spec)).toEqual(['one', 'two']);
    // Text that starts with a dash only runs after `--`.
    expect(recallSearchesInCommand('think recall --limit 3 -- "--engrams flag"', spec)).toEqual(['--engrams flag']);
    expect(recallSearchesInCommand('think recall --all', spec)).toEqual([]);
    expect(recallSearchesInCommand('echo think recall', spec)).toEqual([]);
  });

  it('reads search text and ids from each recall output form', () => {
    const now = recallOutput('auth "token"', [M1, M2]);
    expect(recallsInOutput(now)).toEqual([{ search: 'auth "token"', ids: [M1, M2] }]);

    // Two recalls in one command split on their search lines.
    const two = `${recallOutput('one', [M1])}\n${recallOutput('two', [M2])}`;
    expect(recallsInOutput(two)).toEqual([{ search: 'one', ids: [M1] }, { search: 'two', ids: [M2] }]);

    // Older output: wrappers only, no search line.
    const old = recallOutput('x', [M2, M1]).split('\n').filter((l) => !l.startsWith('search:')).join('\n');
    expect(recallsInOutput(old)).toEqual([{ search: null, ids: [M2, M1] }]);

    expect(recallsInOutput(formatRecallJson('j', [{ id: M1 }, { id: M2 }]))).toEqual([{ search: 'j', ids: [M1, M2] }]);
    expect(recallsInOutput(JSON.stringify([{ id: M2 }]))).toEqual([{ search: null, ids: [M2] }]);
  });
});

describe('think past-recalls (AGT-2865)', () => {
  let saved: Record<string, string | undefined>;
  let tmp: string;
  let projects: string;

  beforeEach(() => {
    saved = { THINK_HOME: process.env.THINK_HOME, HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    tmp = mkdtempSync(join(tmpdir(), 'think-past-recalls-'));
    process.env.THINK_HOME = join(tmp, 'think');
    process.env.HOME = join(tmp, 'home');
    process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
    projects = join(tmp, 'claude', 'projects');
    closeAllCortexDbs();
    vi.spyOn(gitModule, 'listLocalBranches').mockReturnValue([A]);
    for (const id of [M1, M2, FORGOTTEN]) {
      insertMemory(A, { id, ts: '2026-11-01T00:00:00Z', author: 'test', content: `memory ${id}` });
    }
    getCortexDb(A).prepare('UPDATE memories SET deleted_at = ? WHERE id = ?').run('2026-11-02T00:00:00Z', FORGOTTEN);

    const main = join(projects, '-work-repo', `${SESSION}.jsonl`);
    writeTranscript(main, [
      { type: 'permission-mode', permissionMode: 'default', sessionId: SESSION },
      prompt('how do we rotate tokens?'),
      toolUse('tu1', 'think recall "auth token rotation"'),
      // The request log repeats tool results; it is not a recall.
      { type: 'api-request-blob', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: recallOutput('auth token rotation', [M1]) }] } },
      toolResult('tu1', recallOutput('auth token rotation', [M1, FORGOTTEN, NEVER])),
      think('private reasoning is not kept'),
      say('Recalled: the rotation runbook.'),
      toolUse('tu-other', 'ls'),
      toolResult('tu-other', 'a b c'),
      say('Rotating now.'),
      prompt('thanks; next thing'),
      say('Not part of the recall.'),
      // Every returned id is gone: skipped.
      toolUse('tu2', 'think recall "old work"'),
      toolResult('tu2', recallOutput('old work', [FORGOTTEN, NEVER])),
      say('Nothing useful.'),
      // A failed call and a recall tool whose output has no ids: skipped.
      toolUse('tu3', 'think recall "broken"'),
      toolResult('tu3', recallOutput('broken', [M1]), true),
      toolUse('tu4', 'release steps', 'mcp__think__think_recall'),
      toolResult('tu4', [{ type: 'text', text: '- [a/memory] release steps' }]),
      // Older output with no search line takes the command's search text.
      toolUse('tu5', 'think recall --limit 2 "deploy steps"'),
      toolResult('tu5', [{ type: 'text', text: recallOutput('deploy steps', [M2]).replace(/^search:.*\n\n/, '') }]),
      say('Used the deploy memory.'),
    ]);
    // A resumed session copying the first call, and a subagent's transcript.
    writeTranscript(join(projects, '-work-repo', 'copy.jsonl'), [
      toolUse('tu1', 'think recall "auth token rotation"'),
      toolResult('tu1', recallOutput('auth token rotation', [M1])),
    ]);
    writeTranscript(join(projects, '-work-repo', SESSION, 'subagents', 'agent-a1.jsonl'), [
      { ...toolUse('tu6', 'think recall "subagent search"'), isSidechain: true },
      { ...toolResult('tu6', recallOutput('subagent search', [M2])), isSidechain: true },
      { ...say('Subagent used it.'), isSidechain: true },
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeAllCortexDbs();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  it('defaults to the projects folder under CLAUDE_CONFIG_DIR', () => {
    expect(defaultTranscriptsDir()).toBe(projects);
  });

  it('lists each recall with its search text, live ids and the text that followed (AC1, AC3)', async () => {
    const records = await collectPastRecalls(projects);
    const bySearch = Object.fromEntries(records.map((r) => [r.search, r]));
    expect(Object.keys(bySearch).sort()).toEqual(['auth token rotation', 'deploy steps', 'subagent search']);

    const auth = bySearch['auth token rotation'];
    expect(auth.ids).toEqual([M1]);
    expect(auth.followed).toBe('Recalled: the rotation runbook.\n\nRotating now.');
    expect(auth.session).toBe(SESSION);
    expect(auth.cwd).toBe('/work/repo');
    expect(auth.ts).toMatch(/^2026-11-01T/);
    expect(auth.transcript).toBe(join(projects, '-work-repo', `${SESSION}.jsonl`));

    expect(bySearch['deploy steps'].ids).toEqual([M2]);
    expect(bySearch['deploy steps'].followed).toBe('Used the deploy memory.');
    expect(bySearch['subagent search'].followed).toBe('Subagent used it.');
  });

  it('--memories adds the text of each memory, in the order of ids (AGT-2866)', async () => {
    const long = '019a0000-5555-7000-8000-000000000005';
    insertMemory(A, { id: long, ts: '2026-11-01T00:00:00Z', author: 'test', content: 'x'.repeat(MEMORY_TEXT_MAX_CHARS + 10) });
    writeTranscript(join(projects, '-work-repo', 'long.jsonl'), [
      toolUse('tu7', 'think recall "long one"'),
      toolResult('tu7', recallOutput('long one', [long, M1, FORGOTTEN])),
    ]);

    const records = await collectPastRecalls(projects, { memories: true });
    const bySearch = Object.fromEntries(records.map((r) => [r.search, r]));
    expect(bySearch['auth token rotation'].memories).toEqual([{ id: M1, text: `memory ${M1}` }]);
    const cut = bySearch['long one'].memories!;
    expect(cut.map((m) => m.id)).toEqual([long, M1]);
    expect(cut[0].text).toBe(`${'x'.repeat(MEMORY_TEXT_MAX_CHARS)}…`);

    // Without the option the record has no memory text.
    expect((await collectPastRecalls(projects))[0]).not.toHaveProperty('memories');
  });

  it('calls no model and writes no tags (AC2)', async () => {
    const tagCount = () => (getCortexDb(A).prepare('SELECT COUNT(*) AS n FROM tags').get() as { n: number }).n;
    expect(tagCount()).toBe(0);
    await collectPastRecalls(projects); // embed is mocked to throw
    expect(tagCount()).toBe(0);
  });

  it('prints one JSON record per line (AC4)', async () => {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => {
      chunks.push(String(c));
      return true;
    });
    await buildProgram().parseAsync(['node', 'think', 'past-recalls']);
    spy.mockRestore();
    const lines = chunks.join('').split('\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      const r = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(r)).toEqual(['search', 'ids', 'followed', 'session', 'ts', 'cwd', 'transcript']);
    }
  });

  it('reads one transcript file given with --dir', async () => {
    const file = join(projects, '-work-repo', SESSION, 'subagents', 'agent-a1.jsonl');
    const records = await collectPastRecalls(file);
    expect(records.map((r) => r.search)).toEqual(['subagent search']);
    expect(readFileSync(file, 'utf8')).toContain('subagent search');
  });
});

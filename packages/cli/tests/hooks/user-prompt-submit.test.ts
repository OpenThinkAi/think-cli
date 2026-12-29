/**
 * Tests for the Claude Code UserPromptSubmit hook (AGT-312; rewritten for
 * think 4.0 in AGT-2847).
 *
 * AGT-2847:
 * AC1 on each user message the hook asks the daemon for the session's
 *     searches and injects what `think about` returns for them, up to five
 *     memories, without ids
 * AC2 it never calls recall and never writes a tag
 * AC3 with no searches in the session it injects nothing
 * AC4 the user's message is not used as a search
 *
 * AGT-2848 (D-18):
 * AC1 a memory that recall returned earlier in the session is not injected
 * AC2 a memory the hook injected earlier in the session is not injected again
 * AC3 when nothing new is found, the hook prints an empty result
 *
 * Strategy:
 *   - `connectDaemon` is mocked so no real daemon is required. `runHook()`
 *     drives the full stdin→main()→stdout path through in-memory streams.
 *   - The first block scripts the daemon's answers. The second routes the
 *     hook's calls to the daemon's real `session_searches` and `about`
 *     handlers over a throwaway index, so the hook is tested against what
 *     the daemon really returns.
 */
import { Readable, Writable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mock daemon-client before any import of the hook module
// ---------------------------------------------------------------------------

// vi.mock is hoisted to the top of the file by Vitest; variables referenced
// inside the factory must be hoisted too so they are initialised before the
// factory runs. Use vi.hoisted() for this purpose.
const { mockCall, mockClose, mockConnect } = vi.hoisted(() => ({
  mockCall: vi.fn(),
  mockClose: vi.fn(),
  mockConnect: vi.fn(),
}));

vi.mock('../../src/lib/daemon-client.js', () => {
  class DaemonUnavailableError extends Error {
    readonly logPath: string;
    constructor(message: string, logPath: string) {
      super(message);
      this.name = 'DaemonUnavailableError';
      this.logPath = logPath;
    }
  }
  return {
    DaemonUnavailableError,
    connectDaemon: mockConnect,
  };
});

// ---------------------------------------------------------------------------
// Import the hook internals after mocks are wired
// ---------------------------------------------------------------------------

import {
  main,
  searchTextsToAskAbout,
  writeWithContext,
  writeEmpty,
  HOOK_ABOUT_LIMIT,
  HOOK_MAX_SEARCHES,
  isAutomatedMessage,
  HOOK_TIMEOUT_MS,
  HOOK_SEEN_MIN_TIMEOUT_MS,
  HOOK_PROMPT_MAX_CHARS,
  NO_RECALL_LINE,
} from '../../src/hooks/user-prompt-submit.js';
import { handleRecall, type RecallEntry } from '../../src/daemon/recall.js';
import { handleNoRecallNotice, resetNoRecallNoticeForTest } from '../../src/daemon/no-recall-notice.js';
import { handleAbout, resetAboutQueryVectorsForTest, type AboutMemory } from '../../src/daemon/about-handler.js';
import {
  handleSessionSearches,
  handleSessionSeen,
  handleSessionCompacted,
  recordSessionSearch,
  resetSessionSearchesForTest,
} from '../../src/daemon/session-searches.js';
import { getCortexDb, closeAllCortexDbs } from '../../src/db/engrams.js';
import { insertMemory } from '../../src/db/memory-queries.js';
import { insertTag } from '../../src/db/tag-queries.js';
import { getConfigDir, saveConfig, type Config } from '../../src/lib/config.js';
import { recallParagraph } from '../../src/lib/recall-mode.js';
import * as embedModule from '../../src/lib/embed.js';
import * as gitModule from '../../src/lib/git.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ID_1 = '019a0000-0000-7000-8000-000000000001';
const ID_2 = '019a0000-0000-7000-8000-000000000002';

/** A memory as the daemon's `about` method returns it. */
function aboutMemory(content: string, opts: Partial<AboutMemory> = {}): AboutMemory {
  return {
    id: ID_1,
    cortex: 'personal',
    ts: '2026-11-19T12:00:00.000Z',
    kind: 'memory',
    content,
    provenance: 'self',
    trustTier: 'trusted',
    searches: 1,
    similarity: 0.9,
    ...opts,
  };
}

/** A `session_searches` result holding these search texts, oldest first. */
function searches(...texts: string[]): unknown {
  return {
    session_id: 's',
    searches: texts.map((query) => ({ query, ids: [ID_1], at: '2026-12-01T00:00:00.000Z' })),
  };
}

/** An `about` result holding these memories. */
function about(...memories: AboutMemory[]): unknown {
  return { query: 'a search', memories };
}

/** Script the daemon: one answer (or thrown error) per method. */
function daemonAnswers(answers: Record<string, unknown>): void {
  mockCall.mockImplementation(async (method: string) => {
    if (!(method in answers)) throw new Error(`daemon error [method_not_found]: ${method}`);
    const answer = answers[method];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  mockConnect.mockResolvedValue({ call: mockCall, close: mockClose });
}

/** The daemon methods the hook called, in order. */
function methodsCalled(): string[] {
  return mockCall.mock.calls.map((c) => c[0] as string);
}

function contextOf(parsed: unknown): string {
  return (parsed as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
}

/** What Claude Code sends on `SessionStart`; `source: 'compact'` after a compaction. */
function startPayload(source: string, sessionId = 'sess-abc'): Record<string, unknown> {
  return {
    hook_event_name: 'SessionStart',
    source,
    session_id: sessionId,
    transcript_path: `/home/user/.claude/projects/x/${sessionId}.jsonl`,
    cwd: '/home/user',
  };
}

/** The payload shape Claude Code documents for UserPromptSubmit. */
function payload(prompt: string, sessionId = 'sess-abc'): Record<string, unknown> {
  return {
    hook_event_name: 'UserPromptSubmit',
    prompt,
    session_id: sessionId,
    transcript_path: `/home/user/.claude/projects/x/${sessionId}.jsonl`,
    cwd: '/home/user',
  };
}

/**
 * Run the hook's `main(stdin, stdout)` with a synthetic payload.
 *
 * Creates an in-memory Readable that emits the serialised payload and a
 * Writable that collects output. Returns the stdout as a parsed JSON object.
 */
async function runHook(payload: unknown): Promise<unknown> {
  // Build synthetic stdin
  const fakeStdin = new Readable({ read() {} });
  fakeStdin.push(JSON.stringify(payload));
  fakeStdin.push(null); // EOF

  // Build synthetic stdout
  const chunks: Buffer[] = [];
  const fakeStdout = new Writable({
    write(chunk: Buffer, _enc: string, cb: () => void) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
      cb();
    },
  });

  await main(fakeStdin, fakeStdout);

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return JSON.parse(raw);
}

/** Run main() with raw string stdin (for malformed-input tests). */
async function runHookRaw(rawStdin: string): Promise<unknown> {
  const fakeStdin = new Readable({ read() {} });
  fakeStdin.push(rawStdin);
  fakeStdin.push(null);

  const chunks: Buffer[] = [];
  const fakeStdout = new Writable({
    write(chunk: Buffer, _enc: string, cb: () => void) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
      cb();
    },
  });

  await main(fakeStdin, fakeStdout);

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return JSON.parse(raw);
}

// ---------------------------------------------------------------------------
// Unit tests: writeWithContext / writeEmpty output shape
// ---------------------------------------------------------------------------

describe('writeWithContext', () => {
  it('emits valid JSON with the correct hookSpecificOutput shape to injected stream', () => {
    const chunks: Buffer[] = [];
    const out = new Writable({
      write(chunk: Buffer, _enc: string, cb: () => void) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
        cb();
      },
    });
    writeWithContext('some context', out);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8').trim());
    expect(parsed).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: 'some context',
      },
    });
  });
});

describe('writeEmpty', () => {
  it('emits an empty JSON object to injected stream', () => {
    const chunks: Buffer[] = [];
    const out = new Writable({
      write(chunk: Buffer, _enc: string, cb: () => void) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
        cb();
      },
    });
    writeEmpty(out);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8').trim());
    expect(parsed).toEqual({});
  });
});


// ---------------------------------------------------------------------------
// Unit tests: searchTextsToAskAbout
// ---------------------------------------------------------------------------

describe('searchTextsToAskAbout', () => {
  it('returns the search texts most recent first', () => {
    expect(searchTextsToAskAbout(searches('first', 'second', 'third'))).toEqual(['third', 'second', 'first']);
  });

  it('lists a search text run several times once, at its most recent place', () => {
    expect(searchTextsToAskAbout(searches('a', 'b', 'a'))).toEqual(['a', 'b']);
  });

  it('leaves out a blank search text', () => {
    expect(searchTextsToAskAbout(searches('', 'real', '   '))).toEqual(['real']);
  });

  it(`keeps the ${HOOK_MAX_SEARCHES} most recent distinct search texts`, () => {
    const texts = Array.from({ length: HOOK_MAX_SEARCHES + 5 }, (_, i) => `search ${i}`);
    const kept = searchTextsToAskAbout(searches(...texts));
    expect(kept).toHaveLength(HOOK_MAX_SEARCHES);
    expect(kept[0]).toBe(`search ${HOOK_MAX_SEARCHES + 4}`);
    expect(kept).not.toContain('search 4');
    expect(HOOK_MAX_SEARCHES).toBe(3);
  });

  it('returns nothing for a result that is not the expected shape', () => {
    for (const odd of [null, undefined, 'x', 7, [], {}, { searches: 'no' }, { searches: [null, 3, { query: 9 }] }]) {
      expect(searchTextsToAskAbout(odd)).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Integration tests: full stdin → main() → stdout path, scripted daemon
// ---------------------------------------------------------------------------

describe('main() stdin→stdout integration (mocked daemon)', () => {
  beforeEach(() => {
    mockCall.mockReset();
    mockClose.mockReset();
    mockConnect.mockReset();
  });

  it('does nothing on an automated message, and does not contact the daemon', async () => {
    for (const prompt of [
      '<task-notification>\n<task-id>abc</task-id>\n</task-notification>',
      '\n<agent-message from="abc">\nreport\n</agent-message>',
      'Another Claude session sent a message:\n<agent-message from="abc">',
      '[SYSTEM NOTIFICATION - NOT USER INPUT]\nA background task finished.',
    ]) {
      expect(isAutomatedMessage(prompt)).toBe(true);
      expect(await runHook(payload(prompt))).toEqual({});
    }
    expect(mockConnect).not.toHaveBeenCalled();
    expect(isAutomatedMessage('what does a <task-notification> look like?')).toBe(false);
  });

  it("asks for the session's searches, then asks about them, and injects the memories (AC1)", async () => {
    daemonAnswers({
      session_searches: searches('auth token rotation', 'folio sync'),
      about: about(
        aboutMemory('rotate tokens every 30 days'),
        aboutMemory('folio syncs over wifi', { id: ID_2, ts: '2026-11-20T08:00:00.000Z' }),
      ),
    });

    const parsed = await runHook(payload('what project should I work on today?')) as {
      hookSpecificOutput: { hookEventName: string };
    };

    expect(mockCall).toHaveBeenNthCalledWith(1, 'session_searches', { session_id: 'sess-abc' }, HOOK_TIMEOUT_MS);
    expect(mockCall).toHaveBeenNthCalledWith(
      2,
      'about',
      { queries: ['folio sync', 'auth token rotation'], limit: HOOK_ABOUT_LIMIT, session_id: 'sess-abc' },
      expect.any(Number),
    );
    expect(mockCall).toHaveBeenNthCalledWith(
      3,
      'session_seen',
      { session_id: 'sess-abc', ids: [ID_1, ID_2] },
      expect.any(Number),
    );
    expect(parsed.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(contextOf(parsed)).toBe(
      [
        'memories tagged under searches like "folio sync", "auth token rotation":',
        '',
        '2026-11-19  [memory]  <recall-result cortex="personal" kind="memory" provenance="self" trust="trusted">rotate tokens every 30 days</recall-result>',
        '2026-11-20  [memory]  <recall-result cortex="personal" kind="memory" provenance="self" trust="trusted">folio syncs over wifi</recall-result>',
      ].join('\n'),
    );
    expect(mockClose).toHaveBeenCalled();
  });

  it('gives the two daemon calls one time budget between them', async () => {
    daemonAnswers({ session_searches: searches('a search'), about: about() });
    await runHook(payload('anything worth knowing here?'));
    const aboutTimeout = mockCall.mock.calls[1][2] as number;
    expect(aboutTimeout).toBeGreaterThanOrEqual(1);
    expect(aboutTimeout).toBeLessThanOrEqual(HOOK_TIMEOUT_MS);
  });

  it('injects no memory ids, full or shortened (AC1)', async () => {
    daemonAnswers({
      session_searches: searches('auth token rotation'),
      about: about(aboutMemory('rotate tokens'), aboutMemory('second', { id: ID_2 })),
    });

    const ctx = contextOf(await runHook(payload('how do we rotate tokens again?')));
    expect(ctx).toContain('rotate tokens');
    expect(ctx).not.toContain(ID_1);
    expect(ctx).not.toContain(ID_2);
    expect(ctx).not.toContain(ID_1.slice(0, 8));
    expect(ctx).not.toMatch(/\bid=/);
  });

  it(`injects at most ${HOOK_ABOUT_LIMIT} memories even if the daemon returns more (AC1)`, async () => {
    const memories = Array.from({ length: HOOK_ABOUT_LIMIT + 3 }, (_, i) => aboutMemory(`memory number ${i + 1}`));
    daemonAnswers({ session_searches: searches('a search'), about: about(...memories) });

    const ctx = contextOf(await runHook(payload('tell me everything you know')));
    expect(ctx.match(/<recall-result /g)).toHaveLength(HOOK_ABOUT_LIMIT);
    expect(ctx).toContain(`memory number ${HOOK_ABOUT_LIMIT}`);
    expect(ctx).not.toContain(`memory number ${HOOK_ABOUT_LIMIT + 1}`);
  });

  it('never calls recall and never writes a tag (AC2)', async () => {
    daemonAnswers({
      session_searches: searches('auth token rotation'),
      about: about(aboutMemory('rotate tokens')),
      recall: [],
      tag: {},
      session_seen: {},
    });

    await runHook(payload('how do we rotate tokens again?'));
    expect(methodsCalled()).toEqual(['session_searches', 'about', 'session_seen']);
  });

  it('notes nothing as seen when it injects nothing (AGT-2848 AC3)', async () => {
    daemonAnswers({ session_searches: searches('a search'), about: about(), session_seen: {} });
    expect(await runHook(payload('anything new?'))).toEqual({});
    expect(methodsCalled()).toEqual(['session_searches', 'about']);
  });

  it('still injects when noting the memories as seen fails, giving that call a floor of time (AGT-2848)', async () => {
    daemonAnswers({
      session_searches: searches('a search'),
      about: about(aboutMemory('rotate tokens')),
      session_seen: new Error('timeout'),
    });
    expect(contextOf(await runHook(payload('anything new?')))).toContain('rotate tokens');
    expect(mockCall.mock.calls[2][2] as number).toBeGreaterThanOrEqual(HOOK_SEEN_MIN_TIMEOUT_MS);
    expect(mockClose).toHaveBeenCalled();
  });

  it('injects no memory, and asks about nothing, when the session has no searches (AC3)', async () => {
    // The no-recall line (AGT-2850) is covered in no-recall-notice.test.ts; a
    // session already told gets nothing here.
    daemonAnswers({
      session_searches: searches(),
      about: about(aboutMemory('must not appear')),
      no_recall_notice: { session_id: 'sess-abc', say: false },
    });

    const parsed = await runHook(payload('this is the first message of a brand new session'));
    expect(parsed).toEqual({});
    expect(methodsCalled()).not.toContain('about');
    expect(mockClose).toHaveBeenCalled();
  });

  it("does not use the user's message as a search (AC4)", async () => {
    daemonAnswers({
      session_searches: searches('auth token rotation'),
      about: about(aboutMemory('rotate tokens')),
    });

    const ctx = contextOf(await runHook(payload('please look into the zebra-crossing migration for me')));
    // Nothing the hook sent to the daemon, and nothing it injected, carries the message.
    expect(JSON.stringify(mockCall.mock.calls)).not.toContain('zebra-crossing');
    expect(ctx).not.toContain('zebra-crossing');
  });

  it('runs on every user message, however short, and whatever the prompt field holds (D-16)', async () => {
    for (const body of [{ prompt: 'ok' }, { prompt: '' }, {}, { prompt: 42 }, { user_prompt: 'legacy field' }]) {
      daemonAnswers({
        session_searches: searches('auth token rotation'),
        about: about(aboutMemory('rotate tokens')),
      });
      const parsed = await runHook({ hook_event_name: 'UserPromptSubmit', session_id: 's5', ...body });
      expect(contextOf(parsed)).toContain('rotate tokens');
    }
  });

  it('emits empty object when no similar search tagged anything', async () => {
    daemonAnswers({ session_searches: searches('a search'), about: about() });
    expect(await runHook(payload('what is the status of the project?'))).toEqual({});
  });

  it('emits empty object without a session id, and does not connect', async () => {
    for (const body of [{ prompt: 'no session here at all' }, { prompt: 'empty session id', session_id: '' }, { prompt: 'odd', session_id: 7 }]) {
      expect(await runHook(body)).toEqual({});
    }
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it('emits empty object when daemon is unavailable (DaemonUnavailableError)', async () => {
    const { DaemonUnavailableError } = await import('../../src/lib/daemon-client.js');
    mockConnect.mockRejectedValue(new DaemonUnavailableError('daemon not running', '/tmp/daemon.log'));

    expect(await runHook(payload('show me all recent memories please'))).toEqual({});
    expect(mockCall).not.toHaveBeenCalled();
  });

  it('never asks connectDaemon to start the daemon (AGT-2842)', async () => {
    daemonAnswers({ session_searches: searches() });

    await runHook(payload('what did we decide about the hook?'));

    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockConnect).toHaveBeenCalledWith({ spawn: false });
  });

  it('emits empty object when either daemon call rejects (fail-open), and still closes', async () => {
    daemonAnswers({ session_searches: new Error('timeout') });
    expect(await runHook(payload('what was decided in the last meeting?'))).toEqual({});
    expect(mockClose).toHaveBeenCalledTimes(1);

    daemonAnswers({ session_searches: searches('a search'), about: new Error('timeout') });
    expect(await runHook(payload('what was decided in the last meeting?'))).toEqual({});
    expect(mockClose).toHaveBeenCalledTimes(2);
  });

  it('emits empty object against a daemon too old to know the methods', async () => {
    daemonAnswers({});
    expect(await runHook(payload('what was decided in the last meeting?'))).toEqual({});
  });

  it('emits empty object when the daemon answers with something unexpected', async () => {
    for (const odd of [null, 'nope', { memories: 'nope' }, { memories: [null] }, { memories: [{ id: ID_1 }] }]) {
      daemonAnswers({ session_searches: searches('a search'), about: odd });
      expect(await runHook(payload('what was decided in the last meeting?'))).toEqual({});
    }
    daemonAnswers({ session_searches: 'nope', about: about(aboutMemory('must not appear')) });
    expect(await runHook(payload('what was decided in the last meeting?'))).toEqual({});
  });

  it('after a compaction, resets the seen-list and injects nothing (AGT-2849)', async () => {
    daemonAnswers({ session_compacted: { session_id: 'sess-abc' } });
    expect(await runHook(startPayload('compact'))).toEqual({});
    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall).toHaveBeenCalledWith('session_compacted', { session_id: 'sess-abc' }, HOOK_TIMEOUT_MS);
    expect(mockConnect).toHaveBeenCalledWith({ spawn: false });
    expect(mockClose).toHaveBeenCalled();
  });

  it('ignores any other session start, and does not connect (AGT-2849)', async () => {
    for (const source of ['startup', 'resume', 'clear', undefined]) {
      expect(await runHook({ ...startPayload('x'), source })).toEqual({});
    }
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it('after a compaction, fails open when the daemon is too old to know session_compacted (AGT-2849)', async () => {
    daemonAnswers({});
    expect(await runHook(startPayload('compact'))).toEqual({});
    expect(mockClose).toHaveBeenCalled();
  });

  it('emits empty object when stdin is malformed JSON', async () => {
    const parsed = await runHookRaw('not valid json{{{');
    expect(parsed).toEqual({});
    expect(mockConnect).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// What agents are told about the hook
// ---------------------------------------------------------------------------

describe('the managed block where the hook is registered', () => {
  // The hook injects nothing until the agent has run a recall, so the
  // instructions must not tell agents the hook recalls for them. If the
  // hook's behaviour changes, this copy changes with it.
  it.each(['hook', 'both'] as const)('tells agents to run recall, and that the hook does not replace it (%s)', (variant) => {
    const text = recallParagraph(variant);
    expect(text).toContain('Run `think recall "<topic>"`');
    expect(text).toContain('adds memories tagged under searches already run in this session');
    expect(text).toContain('does not replace recall');
    expect(text).not.toMatch(/auto-injected|on every turn|don't need to/i);
  });
});

// ---------------------------------------------------------------------------
// The hook against the daemon's real handlers
// ---------------------------------------------------------------------------

describe('main() against the real session_searches and about handlers (AGT-2847)', () => {
  const CORTEX = 'hook-about-cortex';
  const MODEL = embedModule.EMBEDDING_MODEL_NAME;
  // Each search text embeds to its own axis, so two different ones are unrelated.
  const VECTORS: Record<string, Float32Array> = {
    'auth token rotation': new Float32Array([1, 0, 0]),
    'folio cookbook sync': new Float32Array([0, 1, 0]),
  };
  const UNRELATED = new Float32Array([0, 0, 1]);

  let tmpHome: string;
  let originalHome: string | undefined;
  let embedSpy: ReturnType<typeof vi.spyOn>;
  const handlers: Record<string, (params: Record<string, unknown>) => unknown> = {
    session_searches: handleSessionSearches,
    about: handleAbout,
    session_seen: handleSessionSeen,
    session_compacted: handleSessionCompacted,
  };

  function memory(id: string, content: string): void {
    insertMemory(CORTEX, { id, ts: '2026-11-30T00:00:00Z', author: 'test', content });
  }

  function tagUnder(search: string, memoryId: string): void {
    insertTag(CORTEX, { query: search, embedding: VECTORS[search], embeddingModel: MODEL, memoryId, source: 'live' });
  }

  /** Every tag and memory row, to show nothing was written. */
  function rows(): string {
    return JSON.stringify([
      getCortexDb(CORTEX).prepare('SELECT * FROM tags ORDER BY id').all(),
      getCortexDb(CORTEX).prepare('SELECT id, content, deleted_at FROM memories ORDER BY id').all(),
    ]);
  }

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-hook-about-'));
    process.env.THINK_HOME = tmpHome;
    closeAllCortexDbs();
    resetSessionSearchesForTest();
    resetAboutQueryVectorsForTest();
    saveConfig({ cortex: { active: CORTEX } } as Config);
    getCortexDb(CORTEX);
    vi.spyOn(gitModule, 'listLocalBranches').mockReturnValue([CORTEX]);
    embedSpy = vi.spyOn(embedModule, 'default').mockImplementation(async (text: string) => VECTORS[text] ?? UNRELATED);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    mockCall.mockReset();
    mockClose.mockReset();
    mockConnect.mockReset();
    mockCall.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      const handler = handlers[method];
      if (!handler) throw new Error(`daemon error [method_not_found]: ${method}`);
      return handler(params);
    });
    mockConnect.mockResolvedValue({ call: mockCall, close: mockClose });

    memory(ID_1, 'rotate tokens every 30 days');
    memory(ID_2, 'folio syncs over wifi');
    tagUnder('auth token rotation', ID_1);
    tagUnder('folio cookbook sync', ID_2);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSessionSearchesForTest();
    resetAboutQueryVectorsForTest();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("stays silent until the agent's first recall, then injects what that search tagged (AC1, AC3, D-42)", async () => {
    // First message of the session: no search has run.
    expect(await runHook(payload('auth token rotation', 'sess-1'))).toEqual({});
    expect(embedSpy).not.toHaveBeenCalled();

    // The agent runs a recall; the daemon notes its search text against the session.
    recordSessionSearch('sess-1', 'auth token rotation', []);

    const ctx = contextOf(await runHook(payload('thanks, carry on', 'sess-1')));
    expect(ctx).toBe(
      'memories tagged under searches like "auth token rotation":\n\n' +
        '2026-11-30  [memory]  <recall-result cortex="hook-about-cortex" kind="memory" provenance="self" trust="trusted">rotate tokens every 30 days</recall-result>',
    );
    expect(ctx).not.toContain(ID_1.slice(0, 8));
  });

  it("does not look tags up with the user's message, even one that matches a tag exactly (AC4)", async () => {
    // The message is word for word a tagged search text, but the session searched for something else.
    recordSessionSearch('sess-2', 'something nobody tagged', []);

    expect(await runHook(payload('folio cookbook sync', 'sess-2'))).toEqual({});
    expect(embedSpy.mock.calls.map((c) => c[0])).toEqual(['something nobody tagged']);
  });

  it("injects the memories tagged under any of the session's searches, and only that session's (AC1)", async () => {
    recordSessionSearch('sess-3', 'auth token rotation', []);
    recordSessionSearch('sess-3', 'folio cookbook sync', []);
    recordSessionSearch('sess-other', 'auth token rotation', []);

    const both = contextOf(await runHook(payload('next step please', 'sess-3')));
    expect(both).toContain('rotate tokens every 30 days');
    expect(both).toContain('folio syncs over wifi');

    const other = contextOf(await runHook(payload('next step please', 'sess-other')));
    expect(other).toContain('rotate tokens every 30 days');
    expect(other).not.toContain('folio syncs over wifi');
  });

  it("writes nothing: no tag, no memory, and the hook's lookup is not noted as a search (AC2)", async () => {
    recordSessionSearch('sess-4', 'auth token rotation', []);
    const before = rows();

    await runHook(payload('what do we know?', 'sess-4'));
    await runHook(payload('and what else?', 'sess-4'));

    expect(rows()).toBe(before);
    expect(handleSessionSearches({ session_id: 'sess-4' }).searches.map((s) => s.query)).toEqual(['auth token rotation']);
  });

  it('embeds each of the session\'s search texts once across messages', async () => {
    recordSessionSearch('sess-5', 'auth token rotation', []);

    await runHook(payload('first message', 'sess-5'));
    await runHook(payload('second message', 'sess-5'));
    await runHook(payload('third message', 'sess-5'));

    expect(embedSpy).toHaveBeenCalledTimes(1);
  });

  it('does not inject a memory a recall in the session already returned (AGT-2848 AC1)', async () => {
    // The recall returned ID_1; its search also tagged ID_1.
    recordSessionSearch('sess-6', 'auth token rotation', [ID_1]);
    recordSessionSearch('sess-6', 'folio cookbook sync', []);

    const ctx = contextOf(await runHook(payload('go on', 'sess-6')));
    expect(ctx).not.toContain('rotate tokens every 30 days');
    expect(ctx).toContain('folio syncs over wifi');
  });

  it('does not inject a memory it injected earlier in the session, and then prints the empty result (AGT-2848 AC2, AC3)', async () => {
    recordSessionSearch('sess-7', 'auth token rotation', []);

    expect(contextOf(await runHook(payload('first', 'sess-7')))).toContain('rotate tokens every 30 days');
    expect(await runHook(payload('second', 'sess-7'))).toEqual({});
    expect(await runHook(payload('third', 'sess-7'))).toEqual({});

    // A new search tagging something unseen brings only that.
    recordSessionSearch('sess-7', 'folio cookbook sync', []);
    const ctx = contextOf(await runHook(payload('fourth', 'sess-7')));
    expect(ctx).toContain('folio syncs over wifi');
    expect(ctx).not.toContain('rotate tokens every 30 days');
  });

  it("one session's seen-list does not hold back another's (AGT-2848)", async () => {
    recordSessionSearch('sess-8', 'auth token rotation', [ID_1]);
    recordSessionSearch('sess-9', 'auth token rotation', []);

    expect(await runHook(payload('next', 'sess-8'))).toEqual({});
    expect(contextOf(await runHook(payload('next', 'sess-9')))).toContain('rotate tokens every 30 days');
  });

  it('injects again, after a compaction, what the session had seen before it (AGT-2849 AC2)', async () => {
    // ID_1 was returned by a recall; ID_2 the hook injected.
    recordSessionSearch('sess-10', 'auth token rotation', [ID_1]);
    recordSessionSearch('sess-10', 'folio cookbook sync', []);
    const first = contextOf(await runHook(payload('first', 'sess-10')));
    expect(first).toContain('folio syncs over wifi');
    expect(first).not.toContain('rotate tokens every 30 days');
    expect(await runHook(payload('second', 'sess-10'))).toEqual({});

    expect(await runHook(startPayload('compact', 'sess-10'))).toEqual({});

    const after = contextOf(await runHook(payload('third', 'sess-10')));
    expect(after).toContain('rotate tokens every 30 days');
    expect(after).toContain('folio syncs over wifi');
    // Then never twice again, until the next compaction.
    expect(await runHook(payload('fourth', 'sess-10'))).toEqual({});
  });

  it('a recall after the compaction counts as seen again (AGT-2849)', async () => {
    recordSessionSearch('sess-11', 'auth token rotation', [ID_1]);
    await runHook(startPayload('compact', 'sess-11'));
    recordSessionSearch('sess-11', 'auth token rotation', [ID_1]);
    expect(await runHook(payload('next', 'sess-11'))).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// hook.mode "prompt": recall with the user's message
// ---------------------------------------------------------------------------

describe('main() with hook.mode "prompt"', () => {
  const MESSAGE = 'how do we rotate the auth tokens again?';
  let tmpHome: string;
  let originalHome: string | undefined;

  function configureHook(hook: Record<string, unknown> | undefined): void {
    saveConfig({ cortex: { active: 'personal' }, hook } as unknown as Config);
  }

  /** A recall entry with this score. */
  function match(content: string, score: number, id = ID_1): RecallEntry {
    return {
      id, ts: '2026-11-19T12:00:00.000Z', kind: 'memory', content, topics: [], similarity: score, score,
      cortex: 'personal', compacted_from: null, supersedes: [], activity_seq: null, provenance: 'self', trustTier: 'trusted',
    };
  }

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-hook-prompt-'));
    process.env.THINK_HOME = tmpHome;
    configureHook({ mode: 'prompt' });
    mockCall.mockReset();
    mockClose.mockReset();
    mockConnect.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeAllCortexDbs();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('runs recall with the message and injects the matches at or above the default cutoff, without ids', async () => {
    daemonAnswers({
      recall: [match('rotate every 30 days', 0.8), match('just enough', 0.68, ID_2), match('too far', 0.679, 'x3')],
      session_seen: {},
    });

    const ctx = contextOf(await runHook(payload(`  ${MESSAGE}\n`)));
    expect(ctx).toBe(
      [
        'memories that match this message:',
        '',
        '2026-11-19  [memory]  <recall-result cortex="personal" kind="memory" provenance="self" trust="trusted">rotate every 30 days</recall-result>',
        '2026-11-19  [memory]  <recall-result cortex="personal" kind="memory" provenance="self" trust="trusted">just enough</recall-result>',
      ].join('\n'),
    );
    expect(ctx).not.toContain(ID_1.slice(0, 8));
    // Exactly these params: no session_id, so the search is not noted.
    expect(mockCall.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ['recall', { query: MESSAGE, limit: 15, seen_session_id: 'sess-abc' }],
      ['session_seen', { session_id: 'sess-abc', ids: [ID_1, ID_2] }],
    ]);
    expect(mockCall.mock.calls[0][2] as number).toBeLessThanOrEqual(HOOK_TIMEOUT_MS);
    expect(mockConnect).toHaveBeenCalledWith({ spawn: false });
    expect(mockClose).toHaveBeenCalled();
  });

  it('uses hook.minScore, and the default when it is not a number', async () => {
    const answers = { recall: [match('loose match', 0.5)], session_searches: searches('a'), session_seen: {} };
    configureHook({ mode: 'prompt', minScore: 0.5 });
    daemonAnswers(answers);
    expect(contextOf(await runHook(payload(MESSAGE)))).toContain('loose match');
    configureHook({ mode: 'prompt', minScore: 'low' });
    expect(await runHook(payload(MESSAGE))).toEqual({});
  });

  it(`injects at most ${HOOK_ABOUT_LIMIT}, and a memory held by two cortexes once`, async () => {
    const many = Array.from({ length: 8 }, (_, i) => match(`memory ${i}`, 0.9 - i / 100, `id-${i}`));
    daemonAnswers({ recall: [many[0], { ...many[0], cortex: 'copy' }, ...many.slice(1)], session_seen: {} });
    await runHook(payload(MESSAGE));
    expect(mockCall.mock.calls[1][1]).toEqual({ session_id: 'sess-abc', ids: ['id-0', 'id-1', 'id-2', 'id-3', 'id-4'] });
  });

  it('cuts a long message, without splitting a character', async () => {
    daemonAnswers({ recall: [match('m', 0.9)], session_seen: {} });
    await runHook(payload('😀'.repeat(HOOK_PROMPT_MAX_CHARS + 10)));
    expect((mockCall.mock.calls[0][1] as { query: string }).query).toBe('😀'.repeat(HOOK_PROMPT_MAX_CHARS));
  });

  it('does nothing on a short message or an automated one', async () => {
    daemonAnswers({ recall: [match('must not appear', 0.9)] });
    for (const prompt of ['ok', '   yes, go ahead       ', '<task-notification>\n<task-id>abc</task-id>\n</task-notification>']) {
      expect(await runHook(payload(prompt))).toEqual({});
    }
    expect(mockCall).not.toHaveBeenCalled();
  });

  it('after a compaction, only resets the seen-list', async () => {
    daemonAnswers({ session_compacted: {} });
    expect(await runHook(startPayload('compact'))).toEqual({});
    expect(methodsCalled()).toEqual(['session_compacted']);
  });

  it('with nothing above the cutoff, says once that no recall has run', async () => {
    resetNoRecallNoticeForTest();
    mockCall.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'recall') return [match('too far', 0.3)];
      if (method === 'session_searches') return searches();
      if (method === 'no_recall_notice') return handleNoRecallNotice(params);
      throw new Error(`unexpected ${method}`);
    });
    mockConnect.mockResolvedValue({ call: mockCall, close: mockClose });
    expect(contextOf(await runHook(payload(MESSAGE)))).toBe(NO_RECALL_LINE);
    expect(await runHook(payload(MESSAGE))).toEqual({});
    resetNoRecallNoticeForTest();
  });

  it('with nothing above the cutoff and a recall already run, injects nothing and does not look tags up', async () => {
    daemonAnswers({ recall: [], session_searches: searches('auth'), about: about(aboutMemory('must not appear')) });
    expect(await runHook(payload(MESSAGE))).toEqual({});
    expect(methodsCalled()).toEqual(['recall', 'session_searches']);
  });

  it('fails open on a daemon error or an answer of another shape', async () => {
    for (const recall of [new Error('timeout'), null, 'nope', { results: [] }, [null], [{ id: ID_1, score: 0.9 }]]) {
      daemonAnswers({ recall, session_searches: searches(), no_recall_notice: { say: true } });
      expect(await runHook(payload(MESSAGE))).toEqual({});
    }
    expect(methodsCalled()).not.toContain('session_seen');
  });

  it('any other mode, or a config that cannot be read, is "tags"', async () => {
    daemonAnswers({ session_searches: searches('auth'), about: about(aboutMemory('tagged')), recall: [], session_seen: {} });
    for (const hook of [undefined, { mode: 'tags' }, { mode: 'Prompt' }, { mode: 3 }]) {
      configureHook(hook);
      expect(contextOf(await runHook(payload(MESSAGE)))).toContain('memories tagged under searches like "auth"');
    }
    writeFileSync(join(getConfigDir(), 'config.json'), '{ not json');
    expect(contextOf(await runHook(payload(MESSAGE)))).toContain('memories tagged under');
    expect(methodsCalled()).not.toContain('recall');
  });

  it('against the real recall handler: injects a memory once, and the message is not noted as a search', async () => {
    resetSessionSearchesForTest();
    resetNoRecallNoticeForTest();
    vi.spyOn(gitModule, 'listLocalBranches').mockReturnValue(['personal']);
    vi.spyOn(embedModule, 'default').mockResolvedValue(new Float32Array([1, 0]));
    insertMemory('personal', { id: ID_1, ts: '2026-11-30T00:00:00Z', author: 'test', content: 'thirty days' });
    getCortexDb('personal').prepare('UPDATE memories SET embedding = ? WHERE id = ?')
      .run(new Uint8Array(new Float32Array([0.8, 0.6]).buffer), ID_1);
    const handlers: Record<string, (params: Record<string, unknown>) => unknown> = {
      recall: handleRecall,
      session_searches: handleSessionSearches,
      session_seen: handleSessionSeen,
      no_recall_notice: handleNoRecallNotice,
    };
    mockCall.mockImplementation(async (method: string, params: Record<string, unknown>) => handlers[method](params));
    mockConnect.mockResolvedValue({ call: mockCall, close: mockClose });

    expect(contextOf(await runHook(payload(MESSAGE)))).toContain('thirty days');
    expect(contextOf(await runHook(payload(MESSAGE)))).toBe(NO_RECALL_LINE);
    expect(await runHook(payload(MESSAGE))).toEqual({});
    expect(handleSessionSearches({ session_id: 'sess-abc' }).searches).toEqual([]);
    resetSessionSearchesForTest();
    resetNoRecallNoticeForTest();
  });
});

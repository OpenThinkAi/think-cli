/**
 * AGT-2850 (D-21, D-42) — the prompt hook says once when no recall has run in
 * the session.
 *
 * AC1 on a substantial message in a session with no recall yet, the hook
 *     injects one line saying so
 * AC2 it does not do so on a short message
 * AC3 it does so at most once per session
 *
 * `connectDaemon` is mocked; the hook's calls go to the daemon's real
 * `session_searches` and `no_recall_notice` handlers, so "once per session"
 * is the daemon's in-memory state, as in production.
 */
import { Readable, Writable } from 'node:stream';
import net from 'node:net';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockCall, mockClose, mockConnect } = vi.hoisted(() => ({
  mockCall: vi.fn(),
  mockClose: vi.fn(),
  mockConnect: vi.fn(),
}));

vi.mock('../../src/lib/daemon-client.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/lib/daemon-client.js')>();
  return { ...real, connectDaemon: mockConnect };
});

import {
  main,
  NO_RECALL_LINE,
  NOTICE_MIN_PROMPT_LENGTH,
} from '../../src/hooks/user-prompt-submit.js';
import {
  handleSessionSearches,
  recordSessionSearch,
  resetSessionSearchesForTest,
  SESSION_IDLE_MS,
  MAX_SESSIONS,
} from '../../src/daemon/session-searches.js';
import {
  handleNoRecallNotice,
  takeNoRecallNotice,
  noRecallNoticeCountForTest,
  resetNoRecallNoticeForTest,
  type NoRecallNoticeResult,
} from '../../src/daemon/no-recall-notice.js';
import { parseLineFraming, dispatchRequest } from '../../src/daemon/protocol.js';
import { daemonRpc } from '../../src/lib/daemon-client.js';

const handlers: Record<string, (params: Record<string, unknown>) => unknown> = {
  session_searches: handleSessionSearches,
  no_recall_notice: handleNoRecallNotice,
};

async function runHook(prompt: unknown, sessionId = 'sess-n'): Promise<unknown> {
  const stdin = new Readable({ read() {} });
  stdin.push(JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt, session_id: sessionId }));
  stdin.push(null);
  const chunks: Buffer[] = [];
  const stdout = new Writable({
    write(chunk: Buffer, _enc: string, cb: () => void) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  await main(stdin, stdout);
  return JSON.parse(Buffer.concat(chunks).toString('utf8').trim());
}

function told(prompt: unknown, sessionId?: string): Promise<boolean> {
  return runHook(prompt, sessionId).then((out) => JSON.stringify(out) !== '{}');
}

const LONG = 'please refactor the sync worker so it retries on failure';

describe('the hook says once when no recall has run (AGT-2850)', () => {
  beforeEach(() => {
    resetSessionSearchesForTest();
    resetNoRecallNoticeForTest();
    mockCall.mockReset();
    mockClose.mockReset();
    mockConnect.mockReset();
    mockCall.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      const handler = handlers[method];
      if (!handler) throw new Error(`daemon error [method_not_found]: ${method}`);
      return handler(params);
    });
    mockConnect.mockResolvedValue({ call: mockCall, close: mockClose });
  });

  afterEach(() => {
    resetSessionSearchesForTest();
    resetNoRecallNoticeForTest();
  });

  it('injects one line on a substantial message in a session with no recall (AC1)', async () => {
    const out = (await runHook(LONG)) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(out.hookSpecificOutput.additionalContext).toBe(NO_RECALL_LINE);
    expect(NO_RECALL_LINE).not.toContain('\n');
    expect(NO_RECALL_LINE).toContain('think recall');
    // The message is never sent to the daemon: it is used for its length only.
    expect(JSON.stringify(mockCall.mock.calls)).not.toContain('refactor');
  });

  it('says nothing on a short message, and does not use up the session\'s one line (AC2)', async () => {
    for (const short of ['ok', 'yes go ahead', '   continue please    ', 'x'.repeat(NOTICE_MIN_PROMPT_LENGTH - 1), '', 42, null]) {
      expect(await told(short)).toBe(false);
    }
    expect(mockCall.mock.calls.map((c) => c[0])).not.toContain('no_recall_notice');
    expect(await told('x'.repeat(NOTICE_MIN_PROMPT_LENGTH))).toBe(true);
  });

  it('says it at most once per session, and once for each session (AC3)', async () => {
    expect(await told(LONG, 'sess-a')).toBe(true);
    expect(await told(LONG, 'sess-a')).toBe(false);
    expect(await told('another long message with no recall yet', 'sess-a')).toBe(false);
    expect(await told(LONG, 'sess-b')).toBe(true);
    expect(await told(LONG, 'sess-b')).toBe(false);
  });

  it('says nothing once the session has a recall (D-42)', async () => {
    recordSessionSearch('sess-r', 'sync worker retries', []);
    // No memory tagged under that search: nothing at all is injected.
    handlers.about = () => ({ query: 'x', memories: [] });
    try {
      expect(await told(LONG, 'sess-r')).toBe(false);
      expect(mockCall.mock.calls.map((c) => c[0])).not.toContain('no_recall_notice');
    } finally {
      delete handlers.about;
    }
  });

  it('fails open against a daemon without the request', async () => {
    delete (handlers as Record<string, unknown>).no_recall_notice;
    try {
      expect(await runHook(LONG)).toEqual({});
      expect(mockClose).toHaveBeenCalled();
    } finally {
      handlers.no_recall_notice = handleNoRecallNotice;
    }
  });
});

describe('the no_recall_notice daemon request (AGT-2850)', () => {
  let tmpHome: string;
  let originalHome: string | undefined;

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-no-recall-'));
    process.env.THINK_HOME = tmpHome;
    resetNoRecallNoticeForTest();
  });

  afterEach(() => {
    resetNoRecallNoticeForTest();
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('answers say: true the first time for a session and false after, writing nothing to disk', () => {
    expect(handleNoRecallNotice({ session_id: 's1' })).toEqual({ session_id: 's1', say: true });
    expect(handleNoRecallNotice({ session_id: 's1' })).toEqual({ session_id: 's1', say: false });
    expect(handleNoRecallNotice({ session_id: 's2' }).say).toBe(true);
    expect(readdirSync(tmpHome)).toEqual([]);
  });

  it('requires a session id', () => {
    for (const params of [{}, { session_id: '' }, { session_id: 7 }]) {
      expect(() => handleNoRecallNotice(params)).toThrow(/session_id/);
    }
  });

  it('forgets a session after it has been idle, and holds a bounded number', () => {
    let t = 1_000_000;
    resetNoRecallNoticeForTest(() => t);
    expect(takeNoRecallNotice('idle')).toBe(true);
    t += SESSION_IDLE_MS - 1;
    expect(takeNoRecallNotice('idle')).toBe(false);
    t += SESSION_IDLE_MS;
    expect(takeNoRecallNotice('other')).toBe(true);
    expect(takeNoRecallNotice('idle')).toBe(true);

    resetNoRecallNoticeForTest(() => t);
    for (let i = 0; i < MAX_SESSIONS + 10; i++) takeNoRecallNotice(`s${i}`);
    expect(noRecallNoticeCountForTest()).toBe(MAX_SESSIONS);
  });

  it('is served by the daemon protocol', async () => {
    const sockDir = mkdtempSync(join(tmpdir(), 'tnr-'));
    const socketPath = join(sockDir, 's.sock');
    const server = net.createServer((sock) => {
      (async () => {
        for await (const req of parseLineFraming(sock)) await dispatchRequest(sock, req);
      })().catch(() => sock.destroy());
    });
    await new Promise<void>((res) => server.listen(socketPath, () => res()));
    try {
      const first = (await daemonRpc('no_recall_notice', { session_id: 'rpc' }, { socketPath })) as NoRecallNoticeResult;
      const second = (await daemonRpc('no_recall_notice', { session_id: 'rpc' }, { socketPath })) as NoRecallNoticeResult;
      expect(first.say).toBe(true);
      expect(second.say).toBe(false);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(sockDir, { recursive: true, force: true });
    }
  }, 15_000);
});

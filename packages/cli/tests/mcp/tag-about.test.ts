/**
 * Tests for the AGT-2852 think_tag and think_about MCP tools.
 *
 * In-process tests use InMemoryTransport + MCP Client; the daemon client is
 * mocked, so each test checks the request the tool sends and how it renders
 * the daemon's answer.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { plainToolText } from '../../src/mcp/tools/plain-text.js';

const mockCall = vi.fn();

vi.mock('../../src/lib/daemon-client.js', () => {
  class DaemonUnavailableError extends Error {
    logPath = '/tmp/daemon.log';
    constructor(msg: string) {
      super(msg);
      this.name = 'DaemonUnavailableError';
    }
  }
  return {
    connectDaemon: vi.fn().mockResolvedValue({ call: mockCall, close: vi.fn() }),
    DaemonUnavailableError,
  };
});

async function pair() {
  const { createMcpServer } = await import('../../src/mcp/server.js');
  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);
  return {
    client,
    async call(name: string, args: Record<string, unknown>) {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as Array<{ text: string }>)[0]?.text ?? '';
      return { isError: r.isError === true, text };
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

beforeEach(() => {
  mockCall.mockReset();
});

describe('tools/list', () => {
  it('offers think_tag and think_about alongside think_recall', async () => {
    const p = await pair();
    const names = (await p.client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['think_recall', 'think_tag', 'think_about']));
    await p.close();
  });
});

describe('think_tag', () => {
  it('sends the search text and ids to the daemon tag request and prints what was tagged', async () => {
    const p = await pair();
    mockCall.mockResolvedValue({
      ok: true,
      query: 'auth rotation',
      tagged: [
        { given: '019a3f2c', id: '019a3f2c-0000-7000-8000-000000000001', cortex: 'fx', updated: false },
        { given: '019a3f2c-0000-7000-8000-000000000002', id: '019a3f2c-0000-7000-8000-000000000002', cortex: 'fx', updated: true },
      ],
    });
    const r = await p.call('think_tag', { search: 'auth rotation', ids: ['019a3f2c', '019a3f2c-0000-7000-8000-000000000002'] });
    expect(mockCall).toHaveBeenCalledWith('tag', { query: 'auth rotation', ids: ['019a3f2c', '019a3f2c-0000-7000-8000-000000000002'] });
    expect(r.isError).toBe(false);
    expect(r.text).toBe(
      'tagged 2 memories under "auth rotation"\n' +
        '  [fx] 019a3f2c → 019a3f2c-0000-7000-8000-000000000001\n' +
        '  [fx] 019a3f2c-0000-7000-8000-000000000002  (already tagged under this search; time updated)',
    );
    expect(r.text).not.toMatch(/\x1b/);
    await p.close();
  });

  it('reports unknown and ambiguous ids as an error, and nothing was tagged', async () => {
    const p = await pair();
    mockCall.mockResolvedValue({
      ok: false,
      query: 'auth',
      invalid: [],
      unknown: ['deadbeef'],
      ambiguous: [{ given: '019a', matches: [{ id: '019a-1', cortex: 'fx' }, { id: '019a-2', cortex: 'fx' }], more: false }],
    });
    const r = await p.call('think_tag', { search: 'auth', ids: ['deadbeef', '019a'] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("think_tag: no memory has the id 'deadbeef'");
    expect(r.text).toContain("think_tag: '019a' matches more than one memory");
    expect(r.text).toContain('  [fx] 019a-1');
    expect(r.text.split('\n').at(-1)).toBe('think_tag: nothing was tagged.');
    await p.close();
  });

  it('refuses an empty search text or no ids without calling the daemon', async () => {
    const p = await pair();
    expect((await p.call('think_tag', { search: '  ', ids: ['a'] })).isError).toBe(true);
    expect((await p.call('think_tag', { search: 'auth', ids: [] })).isError).toBe(true);
    expect((await p.call('think_tag', { search: 'auth', ids: 'abc' })).isError).toBe(true);
    expect(mockCall).not.toHaveBeenCalled();
    await p.close();
  });

  it('passes a daemon error through as an error', async () => {
    const p = await pair();
    mockCall.mockRejectedValue(new Error('daemon error [internal]: at most 50 ids per call, got 51'));
    const r = await p.call('think_tag', { search: 'auth', ids: ['a'] });
    expect(r.isError).toBe(true);
    expect(r.text).toBe('think_tag: at most 50 ids per call, got 51\nthink_tag: nothing was tagged.');
    await p.close();
  });

  it('says to restart a daemon too old to know the tag request', async () => {
    const p = await pair();
    mockCall.mockRejectedValue(new Error('daemon error [method_not_found]: unknown method tag'));
    const r = await p.call('think_tag', { search: 'auth', ids: ['a'] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Restart it: think daemon stop, then think daemon start');
    await p.close();
  });
});

describe('think_about', () => {
  const memory = {
    id: '019a3f2c-0000-7000-8000-000000000001',
    cortex: 'fx',
    ts: '2026-11-30T10:00:00Z',
    kind: 'memory',
    content: 'Rotate tokens weekly',
    provenance: 'self',
    trustTier: 'trusted',
    searches: 2,
    similarity: 0.9,
  };

  it('sends the about request and prints what think about prints, with no ids', async () => {
    const p = await pair();
    mockCall.mockResolvedValue({ query: 'token rotation', memories: [memory] });
    const r = await p.call('think_about', { search: 'token rotation' });
    expect(mockCall).toHaveBeenCalledWith('about', { query: 'token rotation' });
    expect(r.isError).toBe(false);
    expect(r.text).toBe(
      'memories tagged under searches like "token rotation":\n\n' +
        '2026-11-30  [memory]  <recall-result cortex="fx" kind="memory" provenance="self" trust="trusted">Rotate tokens weekly</recall-result>',
    );
    expect(r.text).not.toContain('019a3f2c');
    await p.close();
  });

  it('passes limit and threshold when given', async () => {
    const p = await pair();
    mockCall.mockResolvedValue({ query: 'x', memories: [] });
    await p.call('think_about', { search: 'x', limit: 3, threshold: 0.6 });
    expect(mockCall).toHaveBeenCalledWith('about', { query: 'x', limit: 3, threshold: 0.6 });
    await p.close();
  });

  it('says so in one line when nothing is tagged under a similar search', async () => {
    const p = await pair();
    mockCall.mockResolvedValue({ query: 'x', memories: [] });
    const r = await p.call('think_about', { search: 'x' });
    expect(r.isError).toBe(false);
    expect(r.text).toBe('no memories are tagged under searches like "x".');
    await p.close();
  });

  it('refuses an empty search text or a limit that is not a number', async () => {
    const p = await pair();
    expect((await p.call('think_about', { search: '' })).isError).toBe(true);
    const r = await p.call('think_about', { search: 'x', limit: 'five' });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("think_about: limit must be a number, got 'five'");
    expect(mockCall).not.toHaveBeenCalled();
    await p.close();
  });

  it('passes a daemon error through as an error', async () => {
    const p = await pair();
    mockCall.mockRejectedValue(new Error('daemon error [internal]: the limit must be a whole number from 1 to 50'));
    const r = await p.call('think_about', { search: 'x', limit: 99 });
    expect(r.isError).toBe(true);
    expect(r.text).toBe('think_about: the limit must be a whole number from 1 to 50');
    await p.close();
  });
});

describe('plainToolText', () => {
  it('drops colour codes and renames the command prefix', () => {
    expect(plainToolText(['\x1b[36m[fx]\x1b[39m x', 'think tag: y'], 'think tag:', 'think_tag:')).toBe('[fx] x\nthink_tag: y');
  });
});

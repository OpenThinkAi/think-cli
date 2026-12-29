/**
 * Tests for the AGT-315 think_recall MCP tool.
 *
 * In-process tests use InMemoryTransport + MCP Client so no real daemon is needed.
 * The daemon-client module is mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { formatToolResponse, normalizeEntries } from '../../src/mcp/tools/think-recall.js';

// ---------------------------------------------------------------------------
// Mock daemon-client — no real socket needed.
// ---------------------------------------------------------------------------

const mockCall = vi.fn();

vi.mock('../../src/lib/daemon-client.js', () => {
  class DaemonUnavailableError extends Error {
    logPath = '';
    constructor(msg: string) {
      super(msg);
      this.name = 'DaemonUnavailableError';
    }
  }
  return {
    connectDaemon: vi.fn().mockResolvedValue({
      call: mockCall,
      close: vi.fn(),
    }),
    DaemonUnavailableError,
  };
});

// ---------------------------------------------------------------------------
// formatToolResponse — pure formatter unit tests (AGT-2852)
// ---------------------------------------------------------------------------

function entry(over: Record<string, unknown>) {
  return normalizeEntries([{ id: '019a3f2c-0000-7000-8000-000000000001', ts: '2026-05-17T00:00:00Z', kind: 'memory', content: 'x', cortex: 'fx', provenance: 'self', trustTier: 'trusted', ...over } as never]);
}

describe('formatToolResponse', () => {
  it('starts with the search text as a JSON string and gives each memory its short id', () => {
    const text = formatToolResponse('auth "token" rotation', entry({ content: 'Auth uses Ed25519' }));
    const lines = text.split('\n');
    expect(lines[0]).toBe('search: "auth \\"token\\" rotation"');
    expect(text).toContain('2026-05-17  019a3f2c  [memory]  <recall-result');
    expect(text).toContain('id="019a3f2c-0000-7000-8000-000000000001"');
    expect(text).toContain('>Auth uses Ed25519</recall-result>');
  });

  it('ends with the think_tag line, not the shell command', () => {
    const text = formatToolResponse('auth', entry({}));
    const last = text.split('\n').at(-1);
    expect(last).toBe('tag the memories that had real value: call think_tag with search "auth" and their ids');
    expect(text).not.toContain('think tag "auth"');
  });

  it('lengthens a short id that a live neighbour shares', () => {
    const id = '019a3f2c-0000-7000-8000-000000000001';
    const neighbours = new Map([[id, ['019a3f2c-1111-7000-8000-000000000002']]]);
    const text = formatToolResponse('auth', entry({}), { liveNeighbours: neighbours });
    expect(text).toContain('  019a3f2c-0  [memory]');
  });

  it('with no results prints the search line and a note, and no tag line', () => {
    const text = formatToolResponse('nothing', [], { cortex: 'fx' });
    expect(text).toBe('search: "nothing"\n\nnote: no entries matched in fx');
  });

  it('defaults fields an older daemon omits', () => {
    const [e] = normalizeEntries([{ id: 'a', ts: '', content: 'c', cortex: 'x' }]);
    expect(e?.provenance).toBe('unknown');
    expect(e?.trustTier).toBe('untrusted');
    expect(e?.kind).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// think_recall tool — in-process MCP client/server tests
// ---------------------------------------------------------------------------

describe('think_recall MCP tool', () => {
  async function makeClientServerPair() {
    const { createMcpServer } = await import('../../src/mcp/server.js');
    const server = createMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      { name: 'test-client', version: '0.0.0' },
      { capabilities: {} },
    );
    await client.connect(clientTransport);
    return { server, client };
  }

  beforeEach(() => {
    mockCall.mockReset();
  });

  it('appears in tools/list', async () => {
    const { server, client } = await makeClientServerPair();
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);
    expect(names).toContain('think_recall');
    await client.close();
    await server.close();
  });

  it('returns the search text and each memory id when daemon returns entries', async () => {
    const { server, client } = await makeClientServerPair();
    mockCall.mockResolvedValue([
      { id: 'a', ts: '2026-05-17T00:00:00Z', kind: 'memory', content: 'Auth uses Ed25519 since March', cortex: 'fx-tracker' },
    ]);

    const result = await client.callTool({ name: 'think_recall', arguments: { query: 'auth' } });
    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0]?.text).toMatch(/^search: "auth"\n/);
    expect(content[0]?.text).toContain('2026-05-17  a  [memory]  [unknown]  <recall-result cortex="fx-tracker" kind="memory" id="a"');
    expect(content[0]?.text).toContain('Auth uses Ed25519 since March</recall-result>');
    expect(content[0]?.text).toContain('call think_tag with search "auth" and their ids');

    await client.close();
    await server.close();
  });

  it('returns no-results message when daemon returns empty array', async () => {
    const { server, client } = await makeClientServerPair();
    mockCall.mockResolvedValue([]);

    const result = await client.callTool({ name: 'think_recall', arguments: { query: 'nonexistent' } });
    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0]?.text).toBe('search: "nonexistent"\n\nnote: no entries matched in the searched cortexes');

    await client.close();
    await server.close();
  });

  it('returns isError:true when daemon call throws', async () => {
    const { server, client } = await makeClientServerPair();
    mockCall.mockRejectedValue(new Error('daemon RPC failed'));

    const result = await client.callTool({ name: 'think_recall', arguments: { query: 'anything' } });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0]?.text).toMatch(/daemon error/i);

    await client.close();
    await server.close();
  });

  it('returns isError:true when query is empty string', async () => {
    const { server, client } = await makeClientServerPair();
    const result = await client.callTool({ name: 'think_recall', arguments: { query: '' } });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0]?.text).toMatch(/query is required/i);
    await client.close();
    await server.close();
  });

  it('returns isError:true when query is whitespace-only', async () => {
    const { server, client } = await makeClientServerPair();
    const result = await client.callTool({ name: 'think_recall', arguments: { query: '   ' } });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0]?.text).toMatch(/query is required/i);
    await client.close();
    await server.close();
  });

  it('asks for the documented 5 entries when no limit is given', async () => {
    const { server, client } = await makeClientServerPair();
    mockCall.mockResolvedValue([]);

    await client.callTool({ name: 'think_recall', arguments: { query: 'auth' } });
    expect(mockCall).toHaveBeenCalledWith('recall', expect.objectContaining({ query: 'auth', limit: 5 }));

    await client.close();
    await server.close();
  });

  it('passes scope, limit, kind, cortex to daemon when provided', async () => {
    const { server, client } = await makeClientServerPair();
    mockCall.mockResolvedValue([]);

    await client.callTool({
      name: 'think_recall',
      arguments: { query: 'auth', scope: 'active', limit: 3, kind: 'retro', cortex: 'fx-tracker' },
    });

    // source is always tagged 'mcp'; session_id is added only when
    // CLAUDE_CODE_SESSION_ID is set, so match on a superset to stay env-robust.
    expect(mockCall).toHaveBeenCalledWith(
      'recall',
      expect.objectContaining({
        query: 'auth',
        scope: 'active',
        limit: 3,
        kind: 'retro',
        cortex: 'fx-tracker',
        source: 'mcp',
      }),
    );

    await client.close();
    await server.close();
  });
});

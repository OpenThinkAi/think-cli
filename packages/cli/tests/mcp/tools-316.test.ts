/**
 * Tests for the think_sync MCP tool — AGT-316 (think_expand was removed in
 * think 4.0, AGT-2857)
 *
 * Uses InMemoryTransport + mocked daemon-client so no real daemon or stdio is needed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

// ---------------------------------------------------------------------------
// Mock daemon-client
// ---------------------------------------------------------------------------

const mockCall = vi.fn();

vi.mock("../../src/lib/daemon-client.js", () => {
  class DaemonUnavailableError extends Error {
    logPath = "";
    constructor(msg: string) { super(msg); this.name = "DaemonUnavailableError"; }
  }
  return {
    connectDaemon: vi.fn().mockResolvedValue({ call: mockCall, close: vi.fn() }),
    DaemonUnavailableError,
  };
});

// ---------------------------------------------------------------------------
// Mock config so getConfig().cortex.active resolves without ~/.think
// ---------------------------------------------------------------------------

vi.mock("../../src/lib/config.js", () => ({
  getConfig: vi.fn().mockReturnValue({ cortex: { active: "test-cortex" } }),
}));

// ---------------------------------------------------------------------------
// Per-test client/server pair with afterEach teardown
// ---------------------------------------------------------------------------

let currentClient: Client | undefined;
let currentServer: Server | undefined;

afterEach(async () => {
  await currentClient?.close().catch(() => { /* best-effort */ });
  await currentServer?.close().catch(() => { /* best-effort */ });
  currentClient = undefined;
  currentServer = undefined;
});

async function makeClient(): Promise<{ server: Server; client: Client }> {
  // Reset registration table and re-add AGT-316 tools each test so tests are isolated.
  const { createMcpServer, registeredTools } = await import("../../src/mcp/server.js");
  registeredTools.length = 0;
  const { thinkSyncTool } = await import("../../src/mcp/tools/sync.js");
  registeredTools.push(thinkSyncTool);

  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" }, { capabilities: {} });
  await client.connect(clientTransport);
  currentClient = client;
  currentServer = server;
  return { server, client };
}

// ---------------------------------------------------------------------------
// think_sync tests
// ---------------------------------------------------------------------------

describe("think_sync tool (AGT-316)", () => {
  beforeEach(() => {
    mockCall.mockReset();
  });

  it("appears in tools/list", async () => {
    const { client } = await makeClient();
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);
    expect(names).toContain("think_sync");
  });

  it("routes to daemon sync RPC and returns stored kind abbrev-id", async () => {
    mockCall.mockResolvedValueOnce({ entry_id: "01abcdef1234567890", status: "stored" });
    const { client } = await makeClient();
    const result = await client.callTool({
      name: "think_sync",
      arguments: { content: "working on AGT-316", kind: "memory" },
    });
    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0]?.text).toMatch(/✓ stored memory 01abcde/);
    expect(mockCall).toHaveBeenCalledWith("sync", expect.objectContaining({ content: "working on AGT-316", kind: "memory", cortex: "test-cortex" }));
  });

  it("passes topics to daemon when provided", async () => {
    mockCall.mockResolvedValueOnce({ entry_id: "aabbcc1234567890ab", status: "stored" });
    const { client } = await makeClient();
    await client.callTool({
      name: "think_sync",
      arguments: { content: "retro on think-cli", kind: "retro", topics: ["think-cli", "mcp"] },
    });
    expect(mockCall).toHaveBeenCalledWith("sync", expect.objectContaining({ topics: ["think-cli", "mcp"] }));
  });

  it("returns isError:true when daemon throws", async () => {
    mockCall.mockRejectedValueOnce(new Error("daemon offline"));
    const { client } = await makeClient();
    const result = await client.callTool({ name: "think_sync", arguments: { content: "hello" } });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0]?.text).toMatch(/daemon error/);
  });
});

// ---------------------------------------------------------------------------
// think_expand is gone (think 4.0, AGT-2857)
// ---------------------------------------------------------------------------

describe("think_expand removed (AGT-2857)", () => {
  it("is not in the server's tool table", async () => {
    vi.resetModules();
    const { registeredTools } = await import("../../src/mcp/server.js");
    const names = registeredTools.map((t) => t.tool.name);
    expect(names).not.toContain("think_expand");
    expect(names).toContain("think_recall");
  });
});

/**
 * think_recall MCP tool — AGT-315
 *
 * Exposes the daemon `recall` RPC as an MCP tool so agents can retrieve
 * relevant entries mid-conversation without leaving the Claude Code context.
 *
 * Input schema: query, scope, limit, kind, cortex (all per AC #2).
 * Output: the agent-facing `think recall` response — the search text, each
 * memory's short id, and how to tag with `think_tag` (AGT-2852).
 * Error: isError:true content block when the daemon is unavailable (AC #4).
 */

import type { ThinkToolEntry } from '../server.js';
import type { DaemonClient } from '../../lib/daemon-client.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { cortexSet, formatRecallResponse } from '../../lib/recall-format.js';
import { liveMemoryIdNeighbours } from '../../db/memory-queries.js';
import { indexedAccessibleCortexNames, type RecallEntry } from '../../daemon/recall.js';

// ---------------------------------------------------------------------------
// Response (AGT-2852)
//
// The same response `think recall --for-agent` prints, in the tool's form:
//
//   search: "<search text>"
//
//   ── memories (2) ──
//   2026-11-30  019a3f2c  [memory]  <recall-result …>…</recall-result>
//
//   tag the memories that had real value: call think_tag with search "<search text>" and their ids
//
// The search line and each memory's short id are what `think_tag` takes back.
// ---------------------------------------------------------------------------

/** A daemon recall entry as it arrives on the wire: optional fields may be absent. */
type WireRecallEntry = Partial<RecallEntry> & Pick<RecallEntry, 'id' | 'ts' | 'content' | 'cortex'>;

/** Default the fields an older daemon may omit, the way `think recall` does. */
export function normalizeEntries(entries: WireRecallEntry[]): RecallEntry[] {
  return entries.map((e) => ({
    ...e,
    kind: e.kind ?? null,
    topics: e.topics ?? [],
    similarity: e.similarity ?? 0,
    score: e.score ?? e.similarity ?? 0,
    compacted_from: e.compacted_from ?? null,
    supersedes: e.supersedes ?? [],
    superseded_by: e.superseded_by ?? null,
    superseded_at: e.superseded_at ?? null,
    activity_seq: e.activity_seq ?? null,
    provenance: e.provenance ?? 'unknown',
    trustTier: e.trustTier ?? 'untrusted',
  }));
}

/**
 * The live memory ids next to each result id across the cortexes `think_tag`
 * resolves against, so every short id printed is one `think_tag` accepts
 * (AGT-2870). A read of the memory index only. If the index cannot be read,
 * ids are kept unique within the results instead of failing the recall.
 */
function idNeighbours(entries: RecallEntry[]): Map<string, string[]> | undefined {
  if (entries.length === 0) return undefined;
  try {
    return liveMemoryIdNeighbours(indexedAccessibleCortexNames('think_recall'), entries.map((e) => e.id));
  } catch {
    return undefined;
  }
}

/** Entries returned when the caller gives no limit. */
const DEFAULT_LIMIT = 5;

/**
 * Render a recall response for the tool: the search line, each memory with
 * its short id inside the `<recall-result>` wrapper, and the tag line.
 */
export function formatToolResponse(
  query: string,
  entries: RecallEntry[],
  opts: { liveNeighbours?: ReadonlyMap<string, readonly string[]>; cortex?: string } = {},
): string {
  const cortexes = cortexSet(entries);
  // An empty response names the cortex searched, or says what was searched.
  if (cortexes.size === 0) cortexes.add(opts.cortex ?? 'the searched cortexes');
  return formatRecallResponse(query, entries, cortexes, {
    forAgent: true,
    liveNeighbours: opts.liveNeighbours,
    via: 'mcp',
  });
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

async function handler(
  params: Record<string, unknown>,
  client: DaemonClient,
): Promise<CallToolResult> {
  const query = typeof params['query'] === 'string' ? params['query'] : '';
  if (!query.trim()) {
    return {
      content: [{ type: 'text', text: 'think_recall: query is required and must be a non-empty string' }],
      isError: true,
    };
  }

  // Build the daemon RPC params — pass only defined optional fields.
  const rpcParams: Record<string, unknown> = { query, source: 'mcp' };
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
  if (sessionId) rpcParams['session_id'] = sessionId;

  if (typeof params['scope'] === 'string') rpcParams['scope'] = params['scope'];
  // Sent always: a schema default is only a description, and the daemon's own is 20.
  rpcParams['limit'] = typeof params['limit'] === 'number' ? params['limit'] : DEFAULT_LIMIT;
  if (typeof params['kind'] === 'string') rpcParams['kind'] = params['kind'];
  if (typeof params['topic'] === 'string') rpcParams['topic'] = params['topic'];
  if (typeof params['since'] === 'string') rpcParams['since'] = params['since'];
  if (typeof params['cortex'] === 'string') rpcParams['cortex'] = params['cortex'];

  // Log the query's length, not its text: the stderr log outlives the
  // session and the search text can name people or private work.
  process.stderr.write(`[think mcp] recall query (${query.length} chars)\n`);

  let entries: WireRecallEntry[];
  try {
    entries = (await client.call('recall', rpcParams)) as WireRecallEntry[];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: `think_recall: daemon error — ${msg}` }],
      isError: true,
    };
  }

  const recallEntries = normalizeEntries(entries);
  return {
    content: [{
      type: 'text',
      text: formatToolResponse(query, recallEntries, {
        liveNeighbours: idNeighbours(recallEntries),
        cortex: typeof params['cortex'] === 'string' ? params['cortex'] : undefined,
      }),
    }],
  };
}

// ---------------------------------------------------------------------------
// Tool entry — appended to registeredTools by the registration module.
// ---------------------------------------------------------------------------

export const thinkRecallTool: ThinkToolEntry = {
  tool: {
    name: 'think_recall',
    // AC #3 description, plus (AGT-2852) how the response feeds think_tag
    description:
      "Recall entries (memories, retros, events) from the user's think knowledge base, ranked by semantic similarity and recency. Use this when you need to know what's been decided, learned, or done about something the user is currently working on. The response starts with the search text and gives each memory's id; pass both to think_tag for the few memories that had real value.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Semantic query — what you want to recall',
        },
        scope: {
          type: 'string',
          enum: ['active', 'accessible', 'all'],
          default: 'accessible',
          description: 'active = active cortex only; accessible = the cortexes this machine searches by default; all = every local cortex',
        },
        limit: {
          type: 'number',
          default: DEFAULT_LIMIT,
          description: `Maximum number of entries to return (default ${DEFAULT_LIMIT})`,
        },
        kind: {
          type: 'string',
          enum: ['memory', 'retro', 'event'],
          description: 'Filter by entry kind: memory = freeform observations; retro = durable codebase wisdom; event = milestones/decisions/incidents',
        },
        topic: {
          type: 'string',
          description: 'Filter by topic — case-insensitive exact match on the entry topics array.',
        },
        since: {
          type: 'string',
          description: 'ISO-8601 lower bound on entry timestamp (e.g. 2026-05-01). Only entries at or after this date are returned.',
        },
        cortex: {
          type: 'string',
          description: 'Name of the cortex (knowledge base) to query. Defaults to the active cortex or all accessible cortexes when scope is accessible.',
        },
      },
      required: ['query'],
    },
  },
  handler,
};

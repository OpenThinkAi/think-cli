/**
 * Daemon `tag` endpoint — AGT-2843 (think 4.0, D-4/D-5/D-7/D-8/D-10/D-12).
 *
 * `think tag "<search text>" <id>...` records which recalled memories had
 * real value. One tag is one row: the search text, its embedding, the memory
 * id and the time (D-5). The search text is embedded once, as a whole (D-7),
 * and is the agent's search text as it ran recall (D-8). Tags are positive
 * only (D-10): there is nothing here to mark a memory negatively.
 *
 * Ids are resolved before anything is written:
 *   - an id (full or shortened, any case) is a prefix of a live memory's id
 *     (ids are lower case), looked up
 *     in every locally known cortex, the same set `think recall` searches;
 *   - a prefix that matches no memory fails the whole request (`unknown`);
 *   - a prefix that matches more than one memory fails the whole request and
 *     names the candidates (`ambiguous`).
 * Only when every id resolves to exactly one memory is the search text
 * embedded and the tags written, each into the index of the cortex that holds
 * the memory. A memory already tagged under the identical search text gets
 * its tag's time moved to now rather than a second row.
 *
 * Tags are local only (D-31): nothing here queues an L1 line or touches sync.
 *
 * Each tag records where it came from (AGT-2866): `live`, written by an agent
 * in a session, or `backfill`, written by the one-off pass over past session
 * transcripts (D-35, docs/backfill-tagging.md). A backfill write never
 * changes a live tag: a memory already tagged live under the identical
 * search text is reported as `kept` and its row is left as it is.
 *
 * Params:
 *   query   string    (required) the search text, as given to `think recall`
 *   ids     string[]  (required) memory ids, full or shortened
 *   source  string    (optional) 'live' (default) or 'backfill'
 *
 * Returns a TagResult. A request that fails resolution returns
 * `{ ok: false, … }` and writes nothing; malformed params throw.
 */

import { findLiveMemoryIdsByPrefix } from '../db/memory-queries.js';
import { upsertTags, type NewTag, type TagSource } from '../db/tag-queries.js';
import embed, { EMBEDDING_MODEL_NAME } from '../lib/embed.js';
import { indexedAccessibleCortexNames } from './recall.js';

/** Ids are UUIDs; anything with other characters cannot name a memory. */
const ID_CHARS = /^[0-9A-Za-z-]+$/;

/** How many candidates an ambiguous id names. */
export const AMBIGUOUS_SHOWN = 5;

/** Upper bound on ids per request, so one call cannot fan out without limit. */
export const MAX_TAG_IDS = 200;

export interface TagMatch {
  cortex: string;
  id: string;
}

export interface AmbiguousId {
  /** The id as given. */
  given: string;
  /** Up to AMBIGUOUS_SHOWN of the memories it matches. */
  matches: TagMatch[];
  /** True when it matches more than are listed. */
  more: boolean;
}

export interface TaggedMemory extends TagMatch {
  /** The id as given. */
  given: string;
  /** True when the memory already had a tag under this search text; its time was updated. */
  updated: boolean;
  /** True when a backfill write found a live tag under this search text and left it as it was. */
  kept?: boolean;
}

export type TagResult =
  | { ok: true; query: string; source: TagSource; tagged: TaggedMemory[] }
  | { ok: false; query: string; unknown: string[]; invalid: string[]; ambiguous: AmbiguousId[] };

function parseParams(params: Record<string, unknown>): { query: string; ids: string[]; source: TagSource } {
  const query = params['query'];
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new Error('the search text is empty');
  }
  const ids = params['ids'];
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string')) {
    throw new Error('give at least one memory id');
  }
  if (ids.length > MAX_TAG_IDS) {
    throw new Error(`at most ${MAX_TAG_IDS} ids per call, got ${ids.length}`);
  }
  const source = params['source'] ?? 'live';
  if (source !== 'live' && source !== 'backfill') {
    throw new Error("the source must be 'live' or 'backfill'");
  }
  return { query, ids: ids as string[], source };
}

/** One id that resolved to exactly one memory. */
export interface ResolvedId {
  /** The id as given. */
  given: string;
  /** The memory's full id. */
  id: string;
  /** Every candidate cortex that holds it (the same memory in each). */
  cortexes: string[];
}

export interface IdResolution {
  resolved: ResolvedId[];
  unknown: string[];
  invalid: string[];
  ambiguous: AmbiguousId[];
}

/**
 * Resolve memory ids, full or shortened, against the cortexes `think recall`
 * searches. Shared by `think tag` and `think untag` (AGT-2844). Read-only.
 * The caller decides what an unresolved id means; both commands fail whole.
 */
export function resolveMemoryIds(ids: string[], caller: string): IdResolution {
  const cortexes = indexedAccessibleCortexNames(caller);

  const unknown: string[] = [];
  const invalid: string[] = [];
  const ambiguous: AmbiguousId[] = [];
  const resolved: ResolvedId[] = [];

  for (const given of ids) {
    if (!ID_CHARS.test(given)) {
      invalid.push(given);
      continue;
    }
    // Ids are lower case and recall prints them so; an id typed in upper case
    // is also looked up lower-cased (and as given, for any id stored otherwise).
    const prefixes = [...new Set([given, given.toLowerCase()])];
    // One more than we show tells us whether there are more.
    const byId = new Map<string, string[]>();
    for (const cortex of cortexes) {
      for (const prefix of prefixes) {
        for (const id of findLiveMemoryIdsByPrefix(cortex, prefix, AMBIGUOUS_SHOWN + 1)) {
          const holders = byId.get(id) ?? [];
          if (!holders.includes(cortex)) holders.push(cortex);
          byId.set(id, holders);
        }
      }
    }
    if (byId.size === 0) {
      unknown.push(given);
    } else if (byId.size > 1) {
      const all = [...byId.entries()].sort(([a], [b]) => a.localeCompare(b));
      const matches = all.flatMap(([id, holders]) => holders.map((cortex) => ({ cortex, id })));
      ambiguous.push({
        given,
        matches: matches.slice(0, AMBIGUOUS_SHOWN),
        more: matches.length > AMBIGUOUS_SHOWN,
      });
    } else {
      // One memory. The same id held by more than one cortex (the same
      // memory in each) is resolved in every cortex that holds it.
      const [[id, holders]] = [...byId.entries()];
      resolved.push({ given, id, cortexes: holders });
    }
  }

  return { resolved, unknown, invalid, ambiguous };
}

export async function handleTag(params: Record<string, unknown>): Promise<TagResult> {
  const { query, ids, source } = parseParams(params);
  const { resolved, unknown, invalid, ambiguous } = resolveMemoryIds(ids, 'think tag');

  if (unknown.length > 0 || invalid.length > 0 || ambiguous.length > 0) {
    return { ok: false, query, unknown, invalid, ambiguous };
  }

  // Embed once, as a whole (D-7). A failure here writes nothing.
  const embedding = await embed(query);
  const createdAt = new Date().toISOString();

  // The same memory named twice (say, by a short and a full id) is tagged once.
  const perCortex = new Map<string, Map<string, string>>(); // cortex -> memory id -> given
  for (const r of resolved) {
    for (const cortex of r.cortexes) {
      const m = perCortex.get(cortex) ?? new Map<string, string>();
      if (!m.has(r.id)) m.set(r.id, r.given);
      perCortex.set(cortex, m);
    }
  }

  const tagged: TaggedMemory[] = [];
  for (const [cortex, memories] of perCortex) {
    const rows: NewTag[] = [...memories.keys()].map((memoryId) => ({
      query,
      embedding,
      embeddingModel: EMBEDDING_MODEL_NAME,
      memoryId,
      source,
      createdAt,
    }));
    // One transaction per cortex.
    const written = upsertTags(cortex, rows);
    const updated = new Set(written.updated);
    const kept = new Set(written.kept);
    for (const [memoryId, given] of memories) {
      tagged.push({
        cortex,
        id: memoryId,
        given,
        updated: updated.has(memoryId),
        ...(kept.has(memoryId) ? { kept: true } : {}),
      });
    }
  }

  return { ok: true, query, source, tagged };
}

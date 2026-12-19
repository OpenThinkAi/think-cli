/**
 * Daemon `about` endpoint — AGT-2845 (think 4.0, D-14/D-26/D-30/D-38/D-43).
 *
 * `think about "<search text>"` returns the memories tagged under similar
 * searches. It reads only the tags table, in two lookups (D-14):
 *
 *   1. the tags table: embed the search text, keep the tags whose own search
 *      text is at least as close as the threshold, and collect the memory ids
 *      they point at;
 *   2. the memories, by id.
 *
 * It never searches the memories themselves: a memory whose text matches the
 * search but carries no tag is not returned.
 *
 * Order (D-43, D-26):
 *   - a memory tagged by more similar searches comes first. One tag carries
 *     little weight; standing comes from several searches having tagged the
 *     same memory. The count is of distinct search texts;
 *   - ties go to the newer memory. Newer is relative to the other memories
 *     being returned: there is no cutoff and no penalty on a memory's age;
 *   - then the closer search, then the id, so the order is stable.
 *
 * Skipped without error:
 *   - a tag whose memory has been deleted or is not in the index (D-30);
 *   - a tag embedded with a different model than the current one, since
 *     vectors from two models cannot be compared. Tagging the memory again
 *     under the same search re-embeds it;
 *   - a memory whose trust tier is `quarantined`, as `think recall` does by
 *     default.
 *
 * Nothing is written, and the search text is not noted against any session:
 * only a recall an agent ran is a search (D-17).
 *
 * Several search texts in one call (AGT-2847): the prompt hook asks about
 * every search a session has run, so `queries` takes a list in place of
 * `query`. The result is one ranked list, as if the searches were one: a tag
 * counts when its search text is close enough to any of them, and counts once
 * however many of them it is close to. The tags are read once for the whole
 * list. Each search text's vector is kept in the daemon's memory (never on
 * disk), because the hook asks about the same searches on every message.
 *
 * Params:
 *   query      string    the search text; required unless `queries` is given
 *   queries    string[]  several search texts, 1 to 50, in place of `query`
 *   limit      number  (optional) most memories to return, 1 to 50; default
 *                      config.about.limit, else 5
 *   threshold  number  (optional) closeness threshold in [−1, 1]; default
 *                      config.about.threshold, else 0.75
 *   session_id string  (optional, AGT-2848, D-18) leave out every memory that
 *                      session has already seen: one its recalls returned or
 *                      the hook injected (daemon/session-searches.ts). The
 *                      limit is filled from what is left. Reads the seen-list
 *                      only; nothing is noted against the session
 *
 * Returns an AboutResult. Each memory carries its id for callers inside
 * think (the hook keeps a list of what a session has seen); what is printed
 * for an agent never includes it (D-20) — see lib/about-format.ts.
 */

import fs from 'node:fs';
import { getLiveMemoriesByIds } from '../db/memory-queries.js';
import { listTags } from '../db/tag-queries.js';
import { getConfig, MAX_ABOUT_LIMIT, type AboutConfig, type TrustTier } from '../lib/config.js';
import { cosine } from '../lib/cosine.js';
import embed, { EMBEDDING_MODEL_NAME } from '../lib/embed.js';
import { getIndexDbPath } from '../lib/paths.js';
import { defaultSearchCortexNames, deriveProvenance, deriveTrustTier } from './recall.js';
import { getSessionSeenIds } from './session-searches.js';

/** Most memories returned when neither the call nor config says (D-38). */
export const DEFAULT_ABOUT_LIMIT = 5;

/**
 * How close a past search must be to count, when neither the call nor config
 * says. Measured with this embedding model on short search texts: two
 * unrelated searches score about 0.5 to 0.6, rewordings of one search mostly
 * 0.75 and up, and searches on the same subject with a different purpose in
 * between. A number to tune in use.
 */
export const DEFAULT_ABOUT_THRESHOLD = 0.75;

export interface AboutMemory {
  /** The memory's id. For think's own use; never printed for an agent (D-20). */
  id: string;
  cortex: string;
  ts: string;
  /** Null for memories written before kinds existed. */
  kind: string | null;
  content: string;
  provenance: string;
  trustTier: TrustTier;
  /** How many distinct similar searches tagged this memory. */
  searches: number;
  /** Similarity of the closest of those searches, in [−1, 1]. */
  similarity: number;
}

/** Most search texts one call may ask about. */
export const MAX_ABOUT_QUERIES = 50;

export interface AboutResult {
  /** The search text, as given. With several, the first of them. */
  query: string;
  /** Ranked, at most `limit`. Empty when no similar search tagged a live memory. */
  memories: AboutMemory[];
}

interface AboutParams {
  queries: string[];
  limit: number;
  threshold: number;
  sessionId: string | undefined;
}

function parseParams(params: Record<string, unknown>, cfg: AboutConfig | undefined): AboutParams {
  let queries: string[];
  if (params['queries'] !== undefined) {
    if (params['query'] !== undefined) {
      throw new Error("give either 'query' or 'queries', not both");
    }
    const raw = params['queries'];
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ABOUT_QUERIES) {
      throw new Error(`'queries' must be a list of 1 to ${MAX_ABOUT_QUERIES} search texts`);
    }
    if (!raw.every((q): q is string => typeof q === 'string' && q.trim().length > 0)) {
      throw new Error('a search text is empty');
    }
    queries = [...new Set(raw)];
  } else {
    const query = params['query'];
    if (typeof query !== 'string' || query.trim().length === 0) {
      throw new Error('the search text is empty');
    }
    queries = [query];
  }
  const limitRaw = params['limit'] ?? cfg?.limit ?? DEFAULT_ABOUT_LIMIT;
  if (typeof limitRaw !== 'number' || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > MAX_ABOUT_LIMIT) {
    const where = params['limit'] !== undefined ? 'the limit' : 'about.limit';
    throw new Error(`${where} must be a whole number from 1 to ${MAX_ABOUT_LIMIT}, got ${JSON.stringify(limitRaw)}`);
  }

  const thresholdRaw = params['threshold'] ?? cfg?.threshold ?? DEFAULT_ABOUT_THRESHOLD;
  if (typeof thresholdRaw !== 'number' || !Number.isFinite(thresholdRaw) || thresholdRaw < -1 || thresholdRaw > 1) {
    const where = params['threshold'] !== undefined ? 'the threshold' : 'about.threshold';
    throw new Error(`${where} must be a number from -1 to 1, got ${JSON.stringify(thresholdRaw)}`);
  }

  const sessionId = params['session_id'];
  if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.length === 0)) {
    throw new Error("'session_id' must be a non-empty string");
  }

  return { queries, limit: limitRaw, threshold: thresholdRaw, sessionId };
}

/** The cortexes `think recall` searches by default, keeping those with an index. */
function candidateCortexes(activeCortex: string | undefined): string[] {
  const out: string[] = [];
  for (const name of defaultSearchCortexNames(activeCortex, 'think about')) {
    try {
      if (fs.existsSync(getIndexDbPath(name))) out.push(name);
    } catch {
      // A branch whose name is not a valid cortex name has no index.
    }
  }
  // The active cortex first, so a memory held by several cortexes is shown from it.
  return out.sort((a, b) => Number(b === activeCortex) - Number(a === activeCortex));
}

interface Standing {
  /** Distinct similar search texts that tagged the memory, across cortexes. */
  searches: Set<string>;
  /** Similarity of the closest of them. */
  similarity: number;
}

/** Most search-text vectors kept; the least recently used is dropped first. */
const QUERY_VECTOR_CACHE_MAX = 256;

// Search text → its vector, in the daemon's memory only. Map iteration order
// is insertion order and every hit re-inserts, so the first key is the least
// recently used. One embedding model per process, so the text is the whole key.
const queryVectors = new Map<string, Float32Array>();

async function embedSearchText(text: string): Promise<Float32Array> {
  const held = queryVectors.get(text);
  if (held) {
    queryVectors.delete(text);
    queryVectors.set(text, held);
    return held;
  }
  const vec = await embed(text);
  queryVectors.set(text, vec);
  while (queryVectors.size > QUERY_VECTOR_CACHE_MAX) {
    queryVectors.delete(queryVectors.keys().next().value as string);
  }
  return vec;
}

/** Forget every kept search-text vector. Test seam. */
export function resetAboutQueryVectorsForTest(): void {
  queryVectors.clear();
}

export async function handleAbout(params: Record<string, unknown>): Promise<AboutResult> {
  const config = getConfig();
  const { queries, limit, threshold, sessionId } = parseParams(params, config.about);
  const query = queries[0];
  const nothing: AboutResult = { query, memories: [] };
  const activeCortex = config.cortex?.active;
  const cortexes = candidateCortexes(activeCortex);

  // What the session has already seen is never returned to it (D-18).
  const seen = sessionId !== undefined ? getSessionSeenIds(sessionId) : new Set<string>();

  // Read the tags before embedding: with no tags there is nothing to match,
  // and the embedding model need not be loaded at all. A tag on a memory the
  // session has seen is left out here, so the limit fills with unseen ones.
  const tagsByCortex = new Map<string, ReturnType<typeof listTags>>();
  for (const cortex of cortexes) {
    try {
      const tags = listTags(cortex, EMBEDDING_MODEL_NAME).filter((t) => !seen.has(t.memoryId));
      if (tags.length > 0) tagsByCortex.set(cortex, tags);
    } catch (err) {
      // One unreadable index does not take the others down with it.
      process.stderr.write(`think about: cortex "${cortex}" skipped — ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  if (tagsByCortex.size === 0) return nothing;

  const queryVecs: Float32Array[] = [];
  for (const text of queries) queryVecs.push(await embedSearchText(text));

  // Lookup 1: the tags table. Which memories did similar searches tag?
  const standings = new Map<string, Standing>();
  const idsByCortex = new Map<string, Set<string>>();
  for (const [cortex, tags] of tagsByCortex) {
    for (const tag of tags) {
      // The tag's closeness is to the closest of the search texts asked about.
      // A stored vector of another length cannot be compared: it is skipped,
      // which leaves -Infinity here, below any threshold.
      let similarity = -Infinity;
      for (const queryVec of queryVecs) {
        if (tag.embedding.length !== queryVec.length) continue;
        const s = cosine(queryVec, tag.embedding);
        if (s > similarity) similarity = s;
      }
      if (!(similarity >= threshold)) continue;
      const standing = standings.get(tag.memoryId) ?? { searches: new Set<string>(), similarity };
      standing.searches.add(tag.query);
      if (similarity > standing.similarity) standing.similarity = similarity;
      standings.set(tag.memoryId, standing);
      const ids = idsByCortex.get(cortex) ?? new Set<string>();
      ids.add(tag.memoryId);
      idsByCortex.set(cortex, ids);
    }
  }
  if (standings.size === 0) return nothing;

  // Lookup 2: the memories, by id. A tag whose memory is deleted or missing
  // finds no row here and is skipped (D-30).
  const rules = config.cortex?.trustTiers?.rules;
  const found = new Map<string, AboutMemory>();
  for (const [cortex, ids] of idsByCortex) {
    let rows: ReturnType<typeof getLiveMemoriesByIds>;
    try {
      rows = getLiveMemoriesByIds(cortex, [...ids]);
    } catch (err) {
      process.stderr.write(`think about: cortex "${cortex}" skipped — ${err instanceof Error ? err.message : String(err)}\n`);
      continue;
    }
    for (const row of rows) {
      if (found.has(row.id)) continue; // the same memory, already taken from an earlier cortex
      const provenance = deriveProvenance(cortex, row.episode_key, activeCortex);
      const trustTier = deriveTrustTier(provenance, rules);
      if (trustTier === 'quarantined') continue;
      const standing = standings.get(row.id)!;
      found.set(row.id, {
        id: row.id,
        cortex,
        ts: row.ts,
        kind: row.kind ?? null,
        content: row.content,
        provenance,
        trustTier,
        searches: standing.searches.size,
        similarity: standing.similarity,
      });
    }
  }

  const memories = [...found.values()].sort((a, b) =>
    b.searches - a.searches
    || compareNewerFirst(a.ts, b.ts)
    || b.similarity - a.similarity
    || a.id.localeCompare(b.id),
  );
  return { query, memories: memories.slice(0, limit) };
}

/** Newer first, by the memories' own times. A time that does not parse sorts last. */
function compareNewerFirst(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  const va = Number.isNaN(ta) ? -Infinity : ta;
  const vb = Number.isNaN(tb) ? -Infinity : tb;
  if (va === vb) return 0;
  return vb > va ? 1 : -1;
}

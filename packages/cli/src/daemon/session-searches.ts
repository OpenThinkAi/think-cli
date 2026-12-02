/**
 * Per-session record of the searches an agent has run (AGT-2837, D-17, D-19).
 *
 * Each recall that carries a session id notes its exact search text and the
 * memory ids it returned against that session. The hook later asks the daemon
 * for a session's searches (the `session_searches` method) so it can look tags
 * up with what the agent searched for, not with what the user typed.
 *
 * Held in the daemon's memory only: nothing here touches disk, so recall still
 * writes nothing for this. A daemon restart (including the one `think update`
 * does) loses every record, which D-19 accepts.
 *
 * The daemon cannot see a session end, so a session's record is dropped once
 * it has been idle for {@link SESSION_IDLE_MS}. The total held is bounded:
 * at most {@link MAX_SESSIONS} sessions (the least recently active is dropped
 * first) and {@link MAX_SEARCHES_PER_SESSION} searches per session (the oldest
 * is dropped first).
 *
 * AGT-2848 (D-18): the record also holds the ids of the memories the prompt
 * hook injected into the session (the `session_seen` method notes them). With
 * the ids its recalls returned, they make the session's seen-list: the memories
 * the hook does not inject again. Same lifetime: memory only, dropped with the
 * session.
 *
 * AGT-2849 (D-18): the seen-list resets when the session's context is
 * compacted, since the agent has then lost what it had. The prompt hook is
 * also registered for Claude Code's `SessionStart` event with source
 * `compact`, and on it calls the `session_compacted` method: the injected ids
 * are cleared and the recalls run before it stop counting as seen. The
 * searches themselves are kept, so the hook still looks tags up with them.
 */

/** A session's record is dropped after this long with no recall or lookup. */
export const SESSION_IDLE_MS = 6 * 60 * 60 * 1000;
/** Most sessions held at once; the least recently active is dropped first. */
export const MAX_SESSIONS = 500;
/** Most searches held per session; the oldest is dropped first. */
export const MAX_SEARCHES_PER_SESSION = 200;
/** Most memory ids held per search. */
export const MAX_IDS_PER_SEARCH = 100;
/** Most ids of hook-injected memories held per session; the oldest is dropped first. */
export const MAX_INJECTED_PER_SESSION = 1000;
/** Longest memory id `session_seen` accepts. Memory ids are 36-character UUIDs. */
export const MAX_SEEN_ID_LENGTH = 64;

export interface SessionSearch {
  /** The exact search text the recall ran with. */
  query: string;
  /** Ids of the memories that recall returned, in the order returned. */
  ids: string[];
  /** ISO-8601 time the recall ran. */
  at: string;
}

export interface SessionSearchesResult {
  session_id: string;
  /** Oldest first. Empty when the session has no recorded searches. */
  searches: SessionSearch[];
}

interface SessionRecord {
  lastActive: number;
  searches: SessionSearch[];
  /** Ids of the memories the hook injected, oldest first (a Set keeps insertion order). */
  injected: Set<string>;
  /**
   * Index of the first search whose ids count as seen. Searches before it ran
   * before the session's context was last compacted (AGT-2849).
   */
  seenFrom: number;
}

// Map iteration order is insertion order; every touch re-inserts the session,
// so the first key is always the least recently active one.
const sessions = new Map<string, SessionRecord>();

let now: () => number = () => Date.now();

function dropIdle(at: number): void {
  for (const [id, rec] of sessions) {
    if (at - rec.lastActive < SESSION_IDLE_MS) break;
    sessions.delete(id);
  }
}

/** Note one recall's search text and returned ids against a session. */
export function recordSessionSearch(sessionId: string, query: string, ids: readonly string[]): void {
  const at = now();
  dropIdle(at);
  const rec = takeRecord(sessionId, at);
  rec.searches.push({
    query,
    ids: ids.slice(0, MAX_IDS_PER_SEARCH),
    at: new Date(at).toISOString(),
  });
  if (rec.searches.length > MAX_SEARCHES_PER_SESSION) {
    const dropped = rec.searches.length - MAX_SEARCHES_PER_SESSION;
    rec.searches.splice(0, dropped);
    rec.seenFrom = Math.max(0, rec.seenFrom - dropped);
  }
  putRecord(sessionId, rec);
}

/** A session's record, created if new, taken out of the map to be put back as most recent. */
function takeRecord(sessionId: string, at: number): SessionRecord {
  const rec = sessions.get(sessionId) ?? { lastActive: at, searches: [], injected: new Set<string>(), seenFrom: 0 };
  sessions.delete(sessionId);
  rec.lastActive = at;
  return rec;
}

function putRecord(sessionId: string, rec: SessionRecord): void {
  sessions.set(sessionId, rec);
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value as string;
    sessions.delete(oldest);
  }
}

/** Note the ids of memories the hook injected into a session (D-18). */
export function recordSessionInjected(sessionId: string, ids: readonly string[]): void {
  const at = now();
  dropIdle(at);
  const rec = takeRecord(sessionId, at);
  for (const id of ids) {
    // Re-inserting moves an id to the newest end, so the oldest is dropped first.
    rec.injected.delete(id);
    rec.injected.add(id);
  }
  while (rec.injected.size > MAX_INJECTED_PER_SESSION) {
    rec.injected.delete(rec.injected.values().next().value as string);
  }
  putRecord(sessionId, rec);
}

/**
 * The session's context was compacted: reset its seen-list (D-18, AGT-2849).
 * The ids the hook injected are forgotten and the recalls run so far stop
 * counting as seen; the searches are kept for the hook's lookup. Counts as
 * activity. An unknown session has nothing to reset and is not created.
 */
export function resetSessionSeen(sessionId: string): void {
  const at = now();
  dropIdle(at);
  if (!sessions.has(sessionId)) return;
  const rec = takeRecord(sessionId, at);
  rec.injected.clear();
  rec.seenFrom = rec.searches.length;
  putRecord(sessionId, rec);
}

/**
 * The session's seen-list (D-18): every memory id its recalls returned and
 * every id the hook injected into it, since its context was last compacted
 * (AGT-2849). Empty for an unknown session. A pure
 * read: it neither creates the session nor counts as activity.
 */
export function getSessionSeenIds(sessionId: string): Set<string> {
  dropIdle(now());
  const rec = sessions.get(sessionId);
  const seen = new Set<string>();
  if (!rec) return seen;
  for (const search of rec.searches.slice(rec.seenFrom)) for (const id of search.ids) seen.add(id);
  for (const id of rec.injected) seen.add(id);
  return seen;
}

/**
 * A session's searches, oldest first. A lookup counts as activity, so a
 * session the hook keeps asking about is not dropped as idle. An unknown
 * session returns an empty list and is not created.
 */
export function getSessionSearches(sessionId: string): SessionSearch[] {
  const at = now();
  dropIdle(at);
  const rec = sessions.get(sessionId);
  if (!rec) return [];
  sessions.delete(sessionId);
  rec.lastActive = at;
  sessions.set(sessionId, rec);
  return rec.searches.map((s) => ({ query: s.query, ids: [...s.ids], at: s.at }));
}

/**
 * The `session_searches` daemon method.
 *
 * params: `{ session_id: string }` (required, non-empty).
 * result: {@link SessionSearchesResult}.
 */
export function handleSessionSearches(params: Record<string, unknown>): SessionSearchesResult {
  const sessionId = params['session_id'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error("session_searches: 'session_id' is required and must be a non-empty string");
  }
  return { session_id: sessionId, searches: getSessionSearches(sessionId) };
}

export interface SessionSeenResult {
  session_id: string;
}

/**
 * The `session_seen` daemon method: the prompt hook notes the memories it
 * injected, so it does not inject them again in the same session (D-18).
 *
 * params: `{ session_id: string, ids: string[] }` (session id non-empty; ids
 * non-empty strings of at most {@link MAX_SEEN_ID_LENGTH} characters, at most
 * {@link MAX_INJECTED_PER_SESSION} of them).
 * result: {@link SessionSeenResult}.
 */
export function handleSessionSeen(params: Record<string, unknown>): SessionSeenResult {
  const sessionId = params['session_id'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error("session_seen: 'session_id' is required and must be a non-empty string");
  }
  const ids = params['ids'];
  if (
    !Array.isArray(ids)
    || ids.length > MAX_INJECTED_PER_SESSION
    || !ids.every((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= MAX_SEEN_ID_LENGTH)
  ) {
    throw new Error(`session_seen: 'ids' must be a list of at most ${MAX_INJECTED_PER_SESSION} memory ids of at most ${MAX_SEEN_ID_LENGTH} characters`);
  }
  recordSessionInjected(sessionId, ids);
  return { session_id: sessionId };
}

export interface SessionCompactedResult {
  session_id: string;
}

/**
 * The `session_compacted` daemon method: the prompt hook reports that the
 * session's context was compacted, so its seen-list resets (D-18, AGT-2849).
 *
 * params: `{ session_id: string }` (required, non-empty).
 * result: {@link SessionCompactedResult}.
 */
export function handleSessionCompacted(params: Record<string, unknown>): SessionCompactedResult {
  const sessionId = params['session_id'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error("session_compacted: 'session_id' is required and must be a non-empty string");
  }
  resetSessionSeen(sessionId);
  return { session_id: sessionId };
}

/** Number of sessions currently held. Test seam. */
export function sessionCountForTest(): number {
  return sessions.size;
}

/** Drop every record and optionally replace the clock. Test seam. */
export function resetSessionSearchesForTest(clock?: () => number): void {
  sessions.clear();
  now = clock ?? (() => Date.now());
}

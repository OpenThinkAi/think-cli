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
 */

/** A session's record is dropped after this long with no recall or lookup. */
export const SESSION_IDLE_MS = 6 * 60 * 60 * 1000;
/** Most sessions held at once; the least recently active is dropped first. */
export const MAX_SESSIONS = 500;
/** Most searches held per session; the oldest is dropped first. */
export const MAX_SEARCHES_PER_SESSION = 200;
/** Most memory ids held per search. */
export const MAX_IDS_PER_SEARCH = 100;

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
  const rec = sessions.get(sessionId) ?? { lastActive: at, searches: [] };
  sessions.delete(sessionId);
  rec.lastActive = at;
  rec.searches.push({
    query,
    ids: ids.slice(0, MAX_IDS_PER_SEARCH),
    at: new Date(at).toISOString(),
  });
  if (rec.searches.length > MAX_SEARCHES_PER_SESSION) {
    rec.searches.splice(0, rec.searches.length - MAX_SEARCHES_PER_SESSION);
  }
  sessions.set(sessionId, rec);
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value as string;
    sessions.delete(oldest);
  }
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

/** Number of sessions currently held. Test seam. */
export function sessionCountForTest(): number {
  return sessions.size;
}

/** Drop every record and optionally replace the clock. Test seam. */
export function resetSessionSearchesForTest(clock?: () => number): void {
  sessions.clear();
  now = clock ?? (() => Date.now());
}

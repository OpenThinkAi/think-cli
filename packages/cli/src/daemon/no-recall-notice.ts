/**
 * Which sessions have already been told that no recall has run (AGT-2850,
 * D-21).
 *
 * On a substantial message in a session with no recorded search, the prompt
 * hook may inject one line saying no `think recall` has run yet. It says so at
 * most once per session: the hook is a fresh process on every message, so the
 * "already said" state lives here, in the daemon, behind the
 * `no_recall_notice` method.
 *
 * Held in the daemon's memory only: nothing here touches disk. A daemon
 * restart forgets it, so a session may be told once more after one; that is
 * accepted, as D-19 accepts the restart losing a session's searches.
 *
 * A session counts as told when this answers, so if the answer reaches the
 * hook after its time budget the line is never shown for that session: at
 * most once, sometimes not at all. A session whose recalls carry no session
 * id has no recorded search, so it may be told once although it did recall.
 *
 * Bounded like the session searches: a session is forgotten after
 * {@link SESSION_IDLE_MS} without being asked about, and at most
 * {@link MAX_SESSIONS} are held (the least recently asked is dropped first).
 */

import { MAX_SESSIONS, SESSION_IDLE_MS } from './session-searches.js';

export interface NoRecallNoticeResult {
  session_id: string;
  /** True only the first time a session is asked about: say the line now. */
  say: boolean;
}

// Session id → time it was last asked about. Insertion order is kept least
// recently asked first, as in session-searches.ts.
const told = new Map<string, number>();

let now: () => number = () => Date.now();

/**
 * Whether the line should be said for this session now. Returns true the
 * first time a session is asked about and false after that; every ask counts
 * as activity, so a session still being worked in is not forgotten as idle.
 */
export function takeNoRecallNotice(sessionId: string): boolean {
  const at = now();
  for (const [id, last] of told) {
    if (at - last < SESSION_IDLE_MS) break;
    told.delete(id);
  }
  const first = !told.has(sessionId);
  told.delete(sessionId);
  told.set(sessionId, at);
  while (told.size > MAX_SESSIONS) {
    told.delete(told.keys().next().value as string);
  }
  return first;
}

/**
 * The `no_recall_notice` daemon method.
 *
 * params: `{ session_id: string }` (required, non-empty).
 * result: {@link NoRecallNoticeResult}.
 */
export function handleNoRecallNotice(params: Record<string, unknown>): NoRecallNoticeResult {
  const sessionId = params['session_id'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error("no_recall_notice: 'session_id' is required and must be a non-empty string");
  }
  return { session_id: sessionId, say: takeNoRecallNotice(sessionId) };
}

/** Number of sessions currently held. Test seam. */
export function noRecallNoticeCountForTest(): number {
  return told.size;
}

/** Forget every session and optionally replace the clock. Test seam. */
export function resetNoRecallNoticeForTest(clock?: () => number): void {
  told.clear();
  now = clock ?? (() => Date.now());
}

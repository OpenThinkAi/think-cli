/**
 * `SourceConnector` is the framework's only contract with a per-source
 * implementation. The framework owns persistence and scheduling; the
 * connector owns talking to the source and producing events.
 *
 * Cursor opacity is deliberate. Each connector picks its own shape
 * (GitHub: per-endpoint `{ etag, lastModified, since }`; mock: `{ count }`).
 * The framework persists `nextCursor` as JSON-encoded TEXT and feeds it
 * back to the next `poll()` verbatim. A connector that sees `null` is
 * being polled for the first time (or is recovering from an unparseable
 * stored cursor — see scheduler/index.ts).
 *
 * Rate-limit and conditional-GET handling are the connector's
 * responsibility, not the framework's. A 304-on-If-None-Match becomes
 * `{ events: [], nextCursor: same-or-updated-cursor }` — a successful
 * poll that produced no new events.
 */
export interface PollContext<TCursor = unknown> {
  subscription: {
    id: string;
    kind: string;
    pattern: string;
    /**
     * The event kinds this subscription asks for (think-cli#119), or
     * `null`/absent when it has no filter of its own. Kind names are the
     * connector's own (`payload.kind`); the proxy validates them when they are
     * stored. A connector that supports filtering applies this list ahead of
     * any proxy-wide default; one that does not simply ignores it.
     */
    eventKinds?: string[] | null;
  };
  /**
   * Decrypted credential for this subscription, or `null` if none is
   * configured. The framework reads this from the encrypted
   * `source_credentials` table and hands it to the connector for the
   * duration of the poll. Connectors that need a credential should throw
   * on `null` — the failure-isolation branch in the scheduler will turn
   * that into a per-poll error without crashing the tick.
   */
  credential: string | null;
  /**
   * `null` on the first poll for a subscription, or after the previous
   * cursor failed to parse out of storage. Otherwise the verbatim
   * `nextCursor` returned by the previous successful poll.
   */
  cursor: TCursor | null;
}

/**
 * Connectors emit **only terminal events** — events that represent a
 * settled state on the source side (PR merged, ticket closed, transcript
 * finalized, etc.). Closure logic is the connector's responsibility:
 * the connector decides when its source-side artifact is "done" and only
 * then calls back into the framework with an `EventInput`.
 *
 * The proxy enforces this contract at ingest. Events that arrive with
 * `terminal !== true` are logged and dropped — not stored, not curated.
 * The `terminal` field is a literal `true` rather than a plain boolean
 * so a future "preview" mode (non-terminal ingest, off by default) can
 * land as a separate discriminated variant without breaking existing
 * callers — the current contract requires the field to be present and
 * to be the literal `true`.
 *
 * `episodeKey` is the stable source-event identifier (e.g.
 * `github:org/repo#536`, `linear:TEAM-123`, `meeting:<uuid>`) that
 * downstream curated memories group sibling rows under. Two memories
 * produced from the same multi-topic event share an episode key but
 * carry distinct ids — they're siblings, not a chain.
 */
export interface EventInput {
  /**
   * Stable per-source id. The framework dedups via
   * `UNIQUE(subscription_id, id)` + `INSERT OR IGNORE`, so a connector
   * replaying a previously-emitted id is harmless.
   */
  id: string;
  /**
   * Stable per-source event key. Persisted on the events row and
   * stamped onto every memory curated from this event so siblings
   * group together at recall time. Connectors choose the namespace
   * (`github:`, `linear:`, `meeting:`, `mock:`, …).
   */
  episodeKey: string;
  /**
   * Marker that this is a terminal event. Phase 1 of the terminal-event
   * pivot only accepts `true`; the proxy ingest path logs and drops
   * anything else. See module-level JSDoc for the rationale behind the
   * literal-type choice.
   */
  terminal: true;
  /**
   * Optional ISO-8601 timestamp of when the source artifact actually
   * settled — a PR's `merged_at`/`closed_at`, an issue's `closed_at`, a
   * release's `published_at`, a Slack thread root's message time. Becomes
   * the curated memory's `ts`, which drives recall's recency weighting.
   *
   * Set it ONLY when the connector has a clean, unambiguous source date.
   * Leave it unset on missing/garbage/conflicting dates — the writer then
   * falls back to wall-clock insertion time. This is what lets a historical
   * backfill (an old org's years of PRs, or imported old Slack threads)
   * land at each item's REAL chronological position instead of all
   * clustering at "now" and flooding recall's recent window.
   */
  occurredAt?: string;
  payload: unknown;
}

export interface PollResult<TCursor = unknown> {
  events: EventInput[];
  nextCursor: TCursor;
}

/**
 * Result of a `verifyCredential` probe. `ok` is the gate; `detail` is an
 * optional human-readable note for the test endpoint to relay back to
 * the operator (e.g. an HTTP status from the source).
 *
 * **Invariant**: `detail` MUST NOT contain the credential value or any
 * derivative of it. The credential is opaque to the verifier's caller
 * and must stay opaque on the way back. The route that relays this
 * envelope to clients is the only externally visible surface, and AGT-029
 * AC #3 forbids any credential leak there.
 */
export interface VerifyCredentialResult {
  ok: boolean;
  detail?: string;
}

export interface SourceConnector<TCursor = unknown> {
  kind: string;
  poll(ctx: PollContext<TCursor>): Promise<PollResult<TCursor>>;
  /**
   * Optional pre-flight probe used by `POST /v1/subscriptions/:id/credential/test`.
   * Connectors with nothing to verify against (e.g. `mock` for empty
   * input checks; future cron / file-system kinds) can omit it; the
   * route returns `501 Not Implemented` in that case.
   *
   * Implementations must not log, echo, or include the credential in
   * thrown errors. A connector throw is caught at the route boundary
   * and surfaces as `{ ok: false, detail: 'verify failed: <message>' }`,
   * so any credential leak in `Error.message` would land in the response.
   */
  verifyCredential?(credential: string): Promise<VerifyCredentialResult>;
}

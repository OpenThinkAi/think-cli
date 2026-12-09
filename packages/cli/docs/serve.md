# `think serve` — proxy for external event sources

HTTP backend for the open-think CLI, booted with `think serve` (or `npx @openthink/think serve`). Stores **events** fanned out from external sources (GitHub, Linear, Slack, ...) plus the **subscriptions** that describe what each local think install is watching. In-process connectors (driven by a per-subscription scheduler) populate the `events` table; the proxy's own terminal-event curator turns settled events into curated memories and publishes them straight into the team-shared cortex (see [Team-shared cortex](#team-shared-cortex-where-proxy-curated-memories-land)). `think subscribe poll` — the CLI-side command that used to fetch `/v1/events` and feed them into a local pre-daemon pipeline — is now a deprecated no-op; see [Untrusted payloads](#untrusted-payloads--opportunistic-validation).

> Pre-v0.5.0 this code shipped as a separate `open-think-server` npm package. It folded into the CLI in AGT-030; the package is deprecated. `npx open-think-server` now prints a migration message and exits non-zero.

This is the proxy-role rewrite the [think-cli proxy-role pivot](https://openthink.dev) called for. v0.2.0 retired the cortex storage role; v0.3.0 landed the events + subscriptions surface; v0.4.0 landed the poll-worker framework; **v0.5.0 lands the credential vault** (encrypted-at-rest source credentials, write-and-test surface only, never returned). The CLI-side connector glue and the per-source connectors beyond `mock` land in follow-up tickets.

## Endpoints

All success responses wrap the resource in an envelope (`{ subscription }`, `{ subscriptions }`, `{ events, next_since }`) so future metadata can land without breaking consumers. All error responses are `{ error: string, detail?: ... }`.

| Method | Path | Auth | Purpose | Success | Errors |
|---|---|---|---|---|---|
| `GET` | `/v1/health` | — | Liveness probe. **Process-reachable only**, no DB probe. | `200 { status, version }` | — |
| `GET` | `/v1/events` | Bearer | Read events for a subscription. Required `?subscription_id=<id>`; optional `?since=<server_seq>` (default `0`) and `?limit=<n>` (default `100`, max `1000`). Updates `subscriptions.last_polled_at` as a side effect. | `200 { events: [{ id, subscription_id, payload, server_seq, created_at }], next_since }`. **`next_since` is `null` when the page is empty** — retain your prior cursor and re-poll. | `400` invalid query (missing/invalid `subscription_id`, `since`, or `limit` over 1000); `404` unknown `subscription_id` (deliberate — saves you from polling a typo'd id forever) |
| `POST` | `/v1/subscriptions` | Bearer | Create a subscription. Body `{ kind, pattern }` — both trimmed, must be non-empty after trimming; **`kind` is not validated against an allowlist** (connectors define their own kinds, e.g. `github`, `linear`, `slack`). Optional `event_kinds`, `curation` and `max_words` set the [ingest settings](#event-kinds-and-curation-mode) at creation, with the same rules as `PATCH`. **No dedup** — POSTing the same `(kind, pattern)` twice yields two distinct subscriptions, each with its own cursor. Intentional for the fan-out model where each consumer owns its own poll position. Sets a `Location: /v1/subscriptions/{id}` header on the 201. | `201 { subscription: { id, kind, pattern, created_at, last_polled_at, event_kinds, curation, max_words } }` — the three settings are `null` when not set | `400` with `error: "invalid json body"` (malformed/missing JSON), `error: "invalid body"` (schema validation failed; `detail` carries Zod issues), or a plain-words `error` naming an invalid setting |
| `GET` | `/v1/subscriptions` | Bearer | List all subscriptions, ordered by `created_at`. | `200 { subscriptions: [{ id, kind, pattern, created_at, last_polled_at, event_kinds, curation, max_words }] }` | — |
| `GET` | `/v1/subscriptions/:id` | Bearer | Fetch one. | `200 { subscription: {...} }` | `404` unknown id |
| `PATCH` | `/v1/subscriptions/:id` | Bearer | Change a subscription's [ingest settings](#event-kinds-and-curation-mode) in place. Body: any of `event_kinds` (string array), `curation` (`"full"` or `"brief"`), `max_words` (integer `5`-`200`). A field left out is unchanged; `null` clears it back to the proxy default. Nothing else on the subscription changes: its cursor, redact selectors and stored credential stay. | `200 { subscription: {...} }` | `400` unknown event kind (the message lists the valid kinds), `event_kinds` on a non-`github` subscription, an invalid mode or word cap, an unknown field, or an empty body; `404` unknown id |
| `DELETE` | `/v1/subscriptions/:id` | Bearer | Remove. Cascades to events **and stored credentials** for that subscription. | `204` | `404` unknown id |
| `PUT` | `/v1/subscriptions/:id/credential` | Bearer | Store (or rotate) the encrypted credential for a subscription. Body `{ credential: string }` (must be non-empty). Encrypted with AES-256-GCM and persisted to `source_credentials`. **Returns `204` with no body** so the response leaks nothing about whether this was a create vs update. | `204` | `400` invalid/empty body; `404` unknown subscription |
| `POST` | `/v1/subscriptions/:id/credential/test` | Bearer | Verify the stored credential by calling the connector's `verifyCredential`. Connector throws are caught and surfaced as `{ ok: false, detail: 'verify failed: ...' }` — the credential never escapes into a response or log. | `200 { ok: boolean, detail?: string }` | `404` unknown subscription **or** no credential stored (`{ error: 'no credential stored' }`); `501` connector has no `verifyCredential` |
| `PUT` | `/v1/subscriptions/:id/redact` | Bearer | Replace the subscription's redact selectors, applied by the terminal-event curator after the baseline PII strip (see [Third-party content data flow](#third-party-content-data-flow--redact-agt-066)). Body `{ selectors: string[] }` — at most 64, each at most 256 characters, each in the supported JSONPath subset; `[]` clears them. | `200 { id, redact_selectors }` | `400` invalid body or unsupported selector; `404` unknown subscription |

The cortex-sync hub routes (`POST /v1/cortex-sync/push`, `GET /v1/cortex-sync/pull`, and since 3.3.0 `POST` / `GET /v1/cortex-sync/tombstones` for `think forget`) are specified in [`docs/cortex-sync-protocol.md`](../../../docs/cortex-sync-protocol.md). A tombstone push deletes the hub's stored copy of the memory line and stops it being stored again.

Two non-route status codes are reachable:

- **`410 Gone`** for any `/v1/cortexes/*` path — the retired 0.1.x cortex storage routes. Returned **without auth** so operators upgrading from 0.1.x can see the migration pointer without configuring a token first. Body: `{ error: "cortex storage retired", detail: "..." }`.
- **`404 Not Found`** for any other unknown path on an authed call. Body lists the served endpoints. Unauthed callers hit the bearer middleware first and get `401` — set `THINK_TOKEN` if you're diagnosing.

## Auth

`/v1/health` is unauthenticated so load-balancer probes work without credentials. Everything else requires `Authorization: Bearer <THINK_TOKEN>`. The server **fails to boot** if `THINK_TOKEN` is not set.

Comparison is constant-time (`crypto.timingSafeEqual`) — pick a long random token (32+ bytes recommended).

## Storage

Single SQLite file. Path configurable via `THINK_DB_PATH` (default: `./open-think.sqlite` relative to the working directory). The file is created on first boot. Schema:

- `subscriptions(id TEXT PK, kind, pattern, created_at, last_polled_at, cursor, redact_selectors, event_kinds, curation, curation_max_words)` — `cursor` is opaque per-connector JSON (TEXT) the framework persists verbatim; each connector picks its own shape. `redact_selectors` is a JSON string array (NULL = none), set by `PUT /v1/subscriptions/:id/redact`. `event_kinds` (JSON string array), `curation` (`full` or `brief`) and `curation_max_words` are the [ingest settings](#event-kinds-and-curation-mode); each is NULL when not set. An existing database gains the three columns on the next boot, all NULL.
- `events(id, subscription_id, payload_json, episode_key, server_seq INTEGER PK AUTOINCREMENT, created_at)` with `FOREIGN KEY (subscription_id) → subscriptions(id) ON DELETE CASCADE` and `UNIQUE(subscription_id, id)` so `INSERT OR IGNORE` safely tolerates a connector replaying ids on transient errors. `episode_key` is the connector-stamped stable identifier for the source event (e.g. `github:org/repo#536`, `linear:TEAM-123`, `meeting:<uuid>`); downstream proxy-curated memories group sibling rows under it. Index `events_episode_key_ts` on `(episode_key, created_at)` covers per-episode lookups.
- `source_credentials(subscription_id TEXT PK, ciphertext BLOB, nonce BLOB, created_at)` with the same FK cascade off `subscriptions(id)`. AES-256-GCM (12-byte nonce, 16-byte auth tag appended to `ciphertext`). One row per subscription; `PUT /v1/subscriptions/:id/credential` upserts.

Cursor pagination uses `server_seq` as the monotonic cursor. Single-process / single-writer is by design (matches the proxy's original single-tenant decision); a multi-writer setup would need a separate sequence source.

Event `payload` is **connector-defined** — the server stores `payload_json` opaquely and parses it back to JSON on read. No schema is enforced server-side; that responsibility lands with the connectors.

`subscriptions.last_polled_at` has two writers: the `GET /v1/events` read endpoint (so the connector knows someone is consuming) and the scheduler on every successful poll (so operators can see the source side is healthy too). Whichever is more recent wins — both are truthful "most recent activity" signals.

`subscriptions.cursor` was added in 0.4.0; existing 0.3.x DBs are migrated via an idempotent `ALTER TABLE ... ADD COLUMN` on first boot. The same boot also creates `events_sub_id_unique` via `CREATE UNIQUE INDEX IF NOT EXISTS` — this could in principle fail if a 0.3.x DB already contains duplicate `(subscription_id, id)` rows, but in practice 0.3.0 had no event-write path at all (events were only ever inserted by the tests' `:memory:` fixture), so any deployed 0.3.x DB has an empty `events` table and the index always lands cleanly.

`source_credentials` is new in 0.5.0; the table is created via `CREATE TABLE IF NOT EXISTS` on first boot, so the upgrade is silent for existing DBs.

`events.episode_key` lands with the terminal-event pivot (AGT-381). Existing DBs are migrated additively: the column lands nullable, every existing row is backfilled to `legacy:<server_seq>`, then the table is rebuilt to enforce `NOT NULL` going forward. `server_seq` values are preserved across the rebuild so existing `?since=` cursors keep paginating from where consumers left off.

## Connector contract: terminal events only

Connectors emit **only terminal events** — events that represent a settled state on the source side (PR merged, ticket closed, transcript finalized, release published). Closure logic lives inside each connector; the connector decides when its source-side artifact is "done" and only then calls back into the framework with an `EventInput`. Each `EventInput` carries:

- `id` — stable per-source event id (dedup key with `subscription_id`).
- `episodeKey` — stable identifier for the source event (`github:owner/repo#123`, `linear:TEAM-123`, `meeting:<uuid>`, `slack:<workspace>:<channel>:<ts>`, `slack:huddle:<workspace>:<channel>:<file-id>`, …). Curated memories produced from the event group by this key.
- `terminal: true` — literal marker. Phase 1 of the terminal-event pivot accepts only `true`; the proxy ingest path logs and drops anything else (`events_rejected_non_terminal` in the tick outcome). The literal-type shape leaves room for a future opt-in "preview" mode without disturbing existing callers.
- `payload` — connector-defined JSON.

Non-terminal emissions are a contract violation: the framework warns to stderr with `kind`, `subscription_id`, and `event_id`, then drops the event. It is not stored, not curated, and does not advance the per-subscription cursor on its own (the connector's reported `nextCursor` is still respected — the connector knows where it got to even if the proxy refused the payload).

## Running

```sh
THINK_TOKEN=<long-random-token> \
THINK_VAULT_KEY=<base64-32-byte-key> \
NODE_ENV=production \
PORT=4823 \
THINK_DB_PATH=./open-think.sqlite \
THINK_POLL_INTERVAL_SECONDS=600 \
  npx @openthink/think serve
```

`THINK_TOKEN` is required; `THINK_VAULT_KEY` is required when `NODE_ENV=production` (see Credentials); `PORT` defaults to `4823` (was `3000` pre-AGT-030; pass `PORT=3000` to keep the old binding); `THINK_DB_PATH` defaults to `./open-think.sqlite` relative to the working directory; `THINK_POLL_INTERVAL_SECONDS` defaults to `600` (10 minutes); `THINK_CURATION_GLOSSARY` optionally points at a file of acronym expansions for the curator (see [Acronyms and the curation glossary](#acronyms-and-the-curation-glossary)); `THINK_EVENTS_RETENTION_DAYS` defaults to `30`, `0` keeps uncurated events forever (see [Event retention](#event-retention)). All `THINK_*` knobs share the `THINK_` prefix; `NODE_ENV` follows the standard Node convention.

Or via `docker-compose` at the repo root (set `THINK_TOKEN` in the environment first):

```sh
THINK_TOKEN=<...> docker compose up server
```

The compose file publishes the port on `127.0.0.1` only: the proxy speaks plain HTTP with a static bearer token, so it should not be reachable from other machines without TLS. To serve other peers, put a TLS-terminating reverse proxy on the same host in front of `127.0.0.1:4823`, or reach the host over Tailscale/WireGuard.

The container runs with least privilege: a read-only root filesystem, every Linux capability dropped, and `no-new-privileges`. The only writable paths are the `/data` volume (the SQLite DB and `THINK_HOME=/data/think`, so think's config, cortex index and repo persist across container recreation), a `/tmp` tmpfs, and a tmpfs over `/home/node` that is lost on restart. Before 3.2.0, think's own data inside the container lived in the writable layer under `/home/node`, so a cortex configured there must be set up again. One-off root maintenance through `docker compose run` needs an explicit `--cap-add` (for example `--cap-add CHOWN` to fix `/data` ownership). The runtime image does not contain bun.

## Event retention

The `events` table holds raw connector payloads, which for a Slack huddle or a meeting is the verbatim transcript. The proxy keeps a payload only as long as it needs it (AGT-2894):

- **Curated events lose their payload.** After every scheduler tick (polls, then the curator drain) a retention pass sets `payload_json` to JSON `null` on every row with `curated_at` set. The row stays, with its ids, `episode_key` and timestamps, so `UNIQUE(subscription_id, id)` still drops a connector re-emitting the same id instead of curating it twice. `GET /v1/events` returns `payload: null` for such a row.
- **Uncurated events are deleted after the retention window.** The same pass deletes rows with `curated_at` unset whose `created_at` (ingest time) is more than `THINK_EVENTS_RETENTION_DAYS` days ago. Default `30`; `0` keeps uncurated rows forever (curated payloads are still cleared). A row stays uncurated when its curation keeps failing, or when the proxy has no active cortex to curate into.
- **Purge on demand.** `think serve purge --before <date>` deletes every row ingested before the date, curated or not, from the DB at `THINK_DB_PATH`. The date is `YYYY-MM-DD` (midnight UTC) or a full ISO timestamp. It works against a running proxy, and prints the DB path it used: run it with the same `THINK_DB_PATH` (and working directory) as the proxy. Deleting a curated row removes its dedup record: a connector that later re-emits that id (for example after its cursor is reset) gets it curated again.

```bash
think serve purge --before 2026-11-01
# purged 42 event row(s) from /data/open-think.sqlite ingested before 2026-11-01T00:00:00.000Z
```

None of this reaches copies outside the table: proxy volume backups, and memories already written to the team cortex (which stay in its git history).

## If you ran a previous version

`open-think-server@0.1.x` exposed `/v1/cortexes/...` against a Postgres backing store. Those endpoints retired in 0.2.0 (AGT-026); they return 404 in 0.3.0. The migration path for any 0.1.x data is documented in the 0.2.0 README — keep 0.1.x running, run `think cortex migrate --to fs --path <folder>` on each peer, then retire the 0.1.x server. There is no first-class import from a `pg_dump` — file a `gh issue` against `OpenThinkAi/think-cli` if you need one.

The `pgdata` Docker volume from the 0.1.x `docker-compose.yml` is orphaned; clean it up with:

```sh
docker volume ls | grep pgdata
docker volume rm <project>_pgdata
```

## Polling

The server runs a per-subscription scheduler in-process. Every `THINK_POLL_INTERVAL_SECONDS` (default `600`) it iterates active subscriptions, looks up the registered connector for each `kind`, calls `connector.poll({ subscription, credential, cursor })`, and persists the returned events plus the new cursor in a single transaction. `last_polled_at` is bumped on success only — failures leave it untouched so it stays a truthful "last successful contact" signal.

Polls within a tick run **serially**: `node:sqlite` is `DatabaseSync` so JS-level parallelism doesn't help the writes, and per-source rate limits are per-credential so it doesn't help the source either. A wedged connector is bounded by a 60s per-poll timeout; failures are logged, recorded in the tick report, and don't propagate — the next tick retries the failed sub. A tick will not start while the previous tick is still running (overlap guard via `setTimeout`-recurse).

`subscriptions.last_polled_at` is bumped on poll success **and** on every `GET /v1/events` read (see Storage), so it's a "most recent activity" signal rather than a "last successful poll" signal — a recent CLI read keeps the timestamp fresh even if the scheduler-side poll has been failing. Failure-only diagnosis should consult the per-tick scheduler logs (and, eventually, a tick-report endpoint when one lands).

Registered connector kinds:

- **`mock`** — synthetic event generator used by the e2e test. Pattern `"N"` where N is an integer ≥ 1 emits N events per poll with monotonic ids; anything else (non-integer, `"0"`, negatives, empty string) emits 1. Cursor is `{ count: number }`. Implements `verifyCredential` as a non-empty-string check so the credential-test endpoint has a kind to exercise without needing a live source.
- **`github`** (AGT-387) — emits a terminal event for each PR merged, PR closed-unmerged, issue closed, and release published in a subscribed `<owner>/<repo>` (a subscription can [choose which of these it ingests](#event-kinds-and-curation-mode)). Cursor tracks `updated_at`-since plus a FIFO set of emitted release ids. Credential is a GitHub PAT; `verifyCredential` probes `/user`.
- **`linear`** (AGT-392) — emits a terminal event when an issue moves into a `completed`- or `canceled`-type workflow state. Pattern is a Linear team key (e.g. `ENG`). Credential is a personal API key (`lin_api_…`).
- **`meeting`** (AGT-393) — emits one terminal event per finalized meeting transcript. Pattern is the provider; v1 ships Granola, authenticated with a workspace-scoped API key.
- **`notion`** (AGT-395) — emits a terminal event each time a Notion page is observed with the team's "canonical" property asserted. See dedicated section below.
- **`slack`** (AGT-394) — emits one `thread.closed` event per thread the team marks settled via a designated closing reaction on the thread root, plus one `huddle.transcript` event per huddle or transcript file in that thread. See the two dedicated sections below.

The GitHub connector — first real-world target after `mock` — has a forward-looking design sketch at [`serve-design/connectors-github.md`](./serve-design/connectors-github.md), covering per-endpoint cursors, conditional-GET headers, rate-limit handling, and multi-endpoint fan-out.

### Event kinds and curation mode

Two per-subscription settings control how much a subscription writes into the team cortex. Both are unset by default, and an unset subscription behaves as it always has: every event kind, full curation.

| Setting | Values | Applies to |
|---|---|---|
| Event kinds | Any of `pull_request.merged`, `pull_request.closed_unmerged`, `issue.closed`, `release.published` | `github` subscriptions only |
| Curation mode | `full` (1..N paragraph memories per event) or `brief` (one single-line memory per event) | Any subscription |
| Max words | `5`-`200`, default `30`. The word cap for a brief memory; ignored in full mode | Any subscription |

**Where a setting comes from.** For each setting the proxy uses the first of these that is set:

1. The subscription's own value.
2. The proxy-wide environment default, for `github` subscriptions only: `THINK_GITHUB_EVENT_KINDS` (comma-separated kinds), `THINK_GITHUB_CURATION` (`full` or `brief`), `THINK_GITHUB_CURATION_MAX_WORDS`.
3. The built-in default: every kind, `full`, 30 words.

The environment defaults are the quickest way to change an existing deployment: set them and restart, and every GitHub subscription without its own value follows. An invalid value (an unknown kind, an unknown mode, a word cap out of range) stops `think serve` at boot with the variable named, so a typo cannot silently ingest everything.

**Setting them.** On the proxy host:

```sh
# New subscription
think serve subscribe github owner/repo --event-kinds pull_request.merged --curation brief --max-words 30

# Existing subscription, in place. `default` clears a setting back to the proxy default.
think serve set github owner/repo --event-kinds pull_request.merged,release.published
think serve set github owner/repo --curation brief
think serve set github owner/repo --event-kinds default

think serve status    # shows each subscription's own settings
```

From a client, with the bearer token:

```sh
think subscribe add github owner/repo --event-kinds pull_request.merged --curation brief --accept-data-flow
think subscribe set <id> --curation brief --max-words 30
think subscribe set <id> --event-kinds default
think subscribe list  # the `settings` column shows each subscription's own values
```

Use `set` to change a live subscription. Removing and re-adding it would delete its stored credential and its poll position; `set` touches neither, and it leaves the redact selectors alone too. A change applies from the next poll (event kinds) and the next curation pass (curation mode), with no restart.

**What the kind filter does.** The GitHub connector drops unwanted items at the source, before it fetches their comments and reviews, so a filtered subscription also makes fewer GitHub API calls. A skipped item is skipped for good: the poll position still moves past it, so widening the filter later starts from that point and does not bring back what was filtered out. An unknown kind name is rejected with the list of valid kinds, by the CLI and by the proxy.

**What brief mode does.** The curator is asked for exactly one memory: one line saying what changed, who merged, closed or published it, and any ticket reference in the title or body (for example `merged by alice: fixes the OAuth refresh race (AGT-123)`). The proxy then enforces that in code, whatever the model returned: it keeps the first memory only, joins it onto one line, and cuts it at the word cap (a cut memory ends in `…`). For a GitHub event the proxy then puts the repository and the artifact in front of the line, built from the event and not by the model: `owner/repo#536 merged by alice: …` for a pull request or issue, `owner/repo@1.4.0 published by dana: …` for a release. That prefix does not count toward the word cap, and a leading "PR 536" from the model is dropped so the number is not said twice. A release whose tag has characters outside letters, digits and `._+/-` gets no prefix. In brief mode the `comments` and `reviews` fields are removed from the event payload before it is sent to the LLM, so review discussion is neither narrated nor sent to the provider.

### Acronyms and the curation glossary

The curator is told, in both modes, to keep identifiers, product names, acronyms and abbreviations exactly as written, never to expand an acronym unless the event or the glossary gives the expansion, and not to invent facts. Memories curated before this rule existed are not rewritten: an invented expansion already in the team cortex stays there.

To give the curator the real expansions, point `THINK_CURATION_GLOSSARY` at a small text file on the proxy host:

```text
# One TERM = expansion per line. Blank lines and lines starting with # are ignored.
ECP = Edge Control Plane
SLO = Service level objective
```

| | |
|---|---|
| Variable | `THINK_CURATION_GLOSSARY` (path to the file). Unset means no glossary. |
| Format | `TERM = expansion`, split on the first `=`. Both sides are trimmed and must be non-empty. |
| Limits | File at most 64 KB; at most 500 entries; lines at most 200 characters. |
| Malformed lines | Skipped: no `=`, an empty side, a duplicate term (the first definition wins), control characters, an over-long line, or entries past 500. Skipped lines are listed once in the boot log. |
| Matching | Only the entries whose TERM appears in the event's title or payload are sent, as a whole word and case-sensitively (`ECP` matches `ECP-12` but not `ECPS` or `ecp`), so the prompt does not grow with the file. |
| Unreadable file | A set path that is missing, unreadable, not a regular file, or over 64 KB stops `think serve` at boot with the variable named. |
| Reloading | Read once at boot. Restart `think serve` after editing the file. |

The matching entries go to the curator in a delimited `<data source="glossary">` block, with the instruction that these are the only expansions it may use for those terms. The glossary is escaped the same way event content is, so a line in it cannot close the block.

The glossary is read by `think serve` only. Until think 4.0 the daemon's compaction read the same file through `compaction.glossaryPath`; compaction was removed, and that setting is accepted and ignored.

### Notion connector and the canonical-page convention (AGT-395)

Notion pages are perpetually living — there's no intrinsic "closed" state the proxy can wait for. Capture is opt-in via a **team convention**: a configured page property signals "this doc represents a settled decision — curate it now." The connector polls subscribed Notion databases (or workspaces) for pages where that property is asserted, and emits one terminal event per observation. Subsequent edits that re-assert (or simply preserve) the signal emit fresh events under the same `episodeKey`, so each settled version becomes its own curated memory while recall groups them together.

**Default convention**: a **checkbox property named `canonical`** on each page. Flip it to `true` to mark a doc as settled. Override the property name, type, or option value via the subscription pattern.

**Subscription pattern shapes**:

- `db:<database-uuid>` — query a single Notion database with a server-side `last_edited_time > cursor` filter. **Recommended** when the source-of-truth is a database. Most efficient; canonical-property checks happen on each row.
- `ws:<alias>` — workspace-scoped search via `POST /v1/search`. `<alias>` is operator-chosen and appears in the `episodeKey` (Notion internal-integration tokens are workspace-scoped, so the token itself selects the workspace). Use when canonical docs live in many different databases or as free-floating pages.

Both forms accept optional query parameters to override defaults:

| Param | Meaning | Default |
|---|---|---|
| `prop` | Property name on each page | `canonical` |
| `type` | One of `checkbox`, `select`, `multi_select` | `checkbox` |
| `value` | For `select`/`multi_select`, the option name that marks canonical (required) | — |

Examples:

```sh
# Default: checkbox property "canonical" on each row of a database.
think serve subscribe notion 'db:abc123def456'

# Status-driven: emit when a "Status" select is set to "Approved".
think serve subscribe notion 'db:abc123def456?prop=Status&type=select&value=Approved'

# Workspace-wide search using a custom checkbox name.
think serve subscribe notion 'ws:engineering?prop=publish&type=checkbox'

# Credential stored once per subscription. Same env-var pattern as github:
THINK_NOTION_PAT='secret_xxx' think serve creds add notion 'db:abc123def456'
```

**Event shape**: one event per canonical observation.

- `id`: `notion:<scope>:<ref>:<page-id>:<last-edited-iso>` (encodes the edit time so a later re-canonicalization yields a distinct id).
- `episodeKey`: `notion:<scope>:<ref>:<page-id>` (stable across all canonical observations of the same page; downstream recall groups sibling memories under it).
- `payload.kind`: `notion.page.canonical`. Includes the page title, canonical property metadata, `last_edited_time`, and a markdown-ish serialization of the page's block tree (headings, paragraphs, lists, todos, code blocks, dividers).

**Cursor strategy**: `{ lastEditedTime }` advances past every page evaluated — including non-canonical ones — so a page whose canonical property never flips never re-polls until it's actually edited again. The proxy's `events_sub_id_unique` index dedups any boundary re-emission within the same edit timestamp.

**Permissions reminder**: the integration token must be invited to the database (database-scoped) or the relevant top-level pages (workspace search) via Notion's "Connections" UI. A token with no shared content will silently return zero results.

### Adopting the Slack closing-emoji convention (AGT-394)

The `slack` connector emits one `thread.closed` event per thread the team marks settled via a designated closing reaction on the thread root (and, for a huddle thread, a `huddle.transcript` event — see the next section). Subscription `pattern` is a workspace label (free-form, used only in `episodeKey`). The closing reaction is configured via the `THINK_SLACK_CLOSING_REACTION` env var (default `lock`; bare name, no colons — `:lock:` is accepted and normalized). Per poll: `users.conversations` (channels the bot is in) → `conversations.history` (most recent page per channel) → for any thread root carrying the closing reaction, `conversations.replies` to fetch the thread (first 100 messages; `has_more` is surfaced in the payload when truncated) → emit `slack:<workspace>:<channel>:<thread-ts>`. Cursor is a FIFO `emittedThreadKeys` set; below the cap, dedup falls through to `events_sub_id_unique`. Implements `verifyCredential` via `auth.test`.

Slack threads have no native "closed" state — the team opts in by declaring a convention. After `think serve subscribe slack <workspace-label>` and `think serve creds add slack <workspace-label>` (which reads the bot token from `$THINK_SLACK_PAT` or stdin), tell the team:

> When a thread is settled and you want it curated, add the **:lock:** reaction to the **root message** of the thread. The bot will fetch the thread on the next poll tick and curate it. (To use a different emoji, set `THINK_SLACK_CLOSING_REACTION=<bare-name>` on the proxy and restart.)

The bot must be **invited to each channel** you want to capture from — Slack's permission model means `users.conversations` returns only channels the bot is a member of. Required scopes on the bot token: `channels:history`, `groups:history`, `channels:read`, `groups:read`, `reactions:read`, plus — for huddles and attached transcripts — `files:read`, `canvases:read`, and `users:read` (speaker names; without it transcript turns are attributed by raw user id). Teams that don't adopt the convention get nothing — no central infrastructure burden, no spurious events.

### Slack huddles and meeting transcripts

A settled thread that belongs to a huddle — or has a transcript attached — also produces a `huddle.transcript` event, which the curator segments into per-topic memories. The thread root still needs the closing reaction; nothing is captured from a huddle nobody marked.

After a huddle Slack posts one artifact into the channel: the AI **"Huddle notes" canvas**. It does **not** post a `.vtt`, whether or not transcription is on. The verbatim transcript exists as a separate `huddle_transcript` file, shared only into the canvas's internal channel, so its download URL answers a bot token with a `302` to the login page. The text is reachable without the download:

1. The canvas file object carries `huddle_transcript_file_id`.
2. `files.info` on that id with `include_transcription=true` returns every utterance inline as `file.huddle_transcription.lines` — each with `contents`, `start_time_ms`, and a `user_id` (absent when Slack couldn't attribute it). Without the flag the object comes back empty.
3. Speakers are resolved to display names through `users.info`, and the utterances are collapsed into `Speaker: text` turns, consecutive same-speaker lines merged.

`include_transcription` is not in Slack's API reference — it is the parameter Slack's own client sends. The connector therefore treats it as best-effort: if the call errors or returns no lines, the huddle is ingested from the canvas summary instead, and the poll is unaffected. A rate limit is the one failure that propagates, so a throttled poll retries rather than permanently recording the summary for that huddle.

The payload says which source was used:

| `fidelity` | `format` | Source |
| --- | --- | --- |
| `verbatim` | `huddle_transcript` | Slack's native transcript, via the canvas (adds a `speakers` array of display names) |
| `verbatim` | `vtt` | A `.vtt` file someone attached to the thread (e.g. a recording exported from another meeting tool). `.srt` is not parsed. |
| `summary` | `canvas` | The AI huddle-notes canvas, stripped to text — the fallback |

When a thread has a `.vtt` it wins and the canvas is ignored. A file the bot can't download is skipped silently. Transcript text is capped at 500,000 characters; past that it is sliced and the payload carries `truncated: true`. The event id is `slack:huddle:<workspace>:<channel>:<canvas-or-file-id>:transcript`, so a huddle is one episode however it was read, and one already ingested is never re-ingested.

Verbatim capture means the spoken conversation — not a recap of it — is sent to the configured LLM provider for curation. It is gated by the same `THINK_LLM_CONSENT` as every other third-party payload, and the redaction layers described under [Third-party content data flow](#third-party-content-data-flow--redact-agt-066) remove fields by key name only — they do not touch the transcript text itself, so what was said reaches the provider verbatim. The curated memories land in the shared team cortex and stay in its git history permanently. This verbatim capture is intended (since 3.1.0) and has no per-speaker opt-out, so operators should tell everyone who joins huddles in the bot's channels that the closing reaction on a huddle captures what was said, attributed by name.

Read endpoints (`GET /v1/events`, `GET /v1/subscriptions/...`) are unchanged and unaware of the scheduler — connectors and consumers stay decoupled through the events table.

## Untrusted payloads — opportunistic validation

External proxy events are connector-defined and not schema-validated server-side (see [Storage](#storage)). Events are stored opaquely as `payload_json`; nothing scans them until the terminal-event curator picks one up.

**`think subscribe poll`'s old local ingestion path is gone.** It used to fetch `/v1/events`, run the baseline PII strip + per-subscription redact selectors, then `validateEngramContent`'s length-cap + prompt-injection-pattern scan, before writing the result to a local pre-daemon DB. That whole path — including the scan — was removed with the write tier in `3.0.0`. `think subscribe poll` is now a deprecated no-op: it prints a pointer to `think pull <team-cortex>` and exits 0; `--legacy-engrams` exits non-zero with a removal note instead of doing anything.

**What actually happens today:** the proxy's own terminal-event curator (`lib/curator.ts`, invoked from `serve/event-curator.ts` — see [Team-shared cortex](#team-shared-cortex-where-proxy-curated-memories-land)) reads a settled event straight from the `events` table, runs the baseline PII strip and the subscription's redact selectors over the parsed payload (see [below](#third-party-content-data-flow--redact-agt-066)), wraps the result in `<data>` tags, and sends it to the LLM. Each curated memory the LLM returns then goes through `validateEngramContent` in the cortex-writer (`serve/cortex-writer.ts`) before it is appended to the team cortex: content over 4,000 characters is truncated, and a prompt-injection-pattern match is logged to the server's stderr with the event id (AGT-2333). The `<data>` wrap is defense-in-depth against prompt injection reaching the curator model; the scan is the same check every other cortex ingest path runs.

This is **opportunistic warning, not a security boundary** — see [`SECURITY.md`](../../SECURITY.md#untrusted-content--pulled-memories-proxy-events-file-imports). The regex list is bypassable by paraphrase, and a matching memory is still written (the warning is for the operator). The actual line of defense is the system prompt on any downstream LLM call, which instructs the model to treat `<data>` / `<recall-result>` content as inert data; proxy-authored rows carry `proxy:*` provenance, which resolves to `untrusted` under the default trust rules. If you operate a multi-tenant proxy, or subscribe to a connector source you don't fully trust, treat every row that lands on the team cortex as third-party content.

## Third-party content data flow + redact (AGT-066)

`think subscribe` connectors pull events authored by **other people** — commenters on a GitHub issue, reporters of a Linear ticket, senders of a webhook — and the full payload is what the proxy's terminal-event curator sends to an LLM to produce a memory. With `THINK_LLM_CONSENT` (or `cortex.llmConsent`) granted for the configured provider, that content reaches it.

`think subscribe add` requires explicit acknowledgment of this data flow:

- **Interactive sessions** show a y/N prompt naming the kind/pattern + reminding that the curator route to the configured LLM provider is gated by separate consent.
- **Non-interactive sessions** (CI, scripts) must pass `--accept-data-flow` or the command refuses with a pointer to that flag.

> **Breaking change as of AGT-066.** Pre-AGT-066 `think subscribe add <kind> <pattern>` succeeded silently. Existing CI/script callers that don't pass `--accept-data-flow` now exit 1 with an actionable error naming the flag. This is intentional — the friction is the point.

**Two redaction layers run on the proxy, in the terminal-event curator, before the payload reaches the LLM** (AGT-2337). They apply to the parsed JSON payload; a payload that isn't JSON is passed through unchanged. Both work by key path — they remove whole fields and never rewrite free text, so a name or email typed into a comment body is not caught. The redacted payload is what the LLM sees and therefore what can reach the curated memory; the raw payload is stored as-is in the proxy's `events` table until the event is curated (see [Event retention](#event-retention)).

### 1. Baseline PII strip

Recursive walk over the payload's keys, removing any field whose name matches the baseline list (case-insensitive on the standard hyphenated form for headers):

| Pattern | Catches |
|---|---|
| `email`, `*_email`, `email_*` | `email`, `commenter_email`, `from_email`, `notification_email` |
| `gpg`, `gpg_*`, `*_gpg` | `gpg`, `gpg_key`, `signing_gpg` |
| `ip`, `*_ip`, `ip_*`, `x-real-ip`, `x-forwarded-for`, `client-ip` | webhook delivery headers and connector-emitted IP fields |
| `phone`, `*_phone`, `phone_*` | any field whose name suggests a phone number (`phone_number`, `phone_primary`, `phone_country`, `last_phone`, etc.) |

Implementation in `packages/cli/src/lib/subscribe-redact.ts` (`stripBaselinePii`). Strings, numbers, and other primitives pass through unchanged. The function deep-copies — it never mutates the input.

### 2. Per-subscription redact selectors

Stored per subscription on the proxy (`subscriptions.redact_selectors`, set through `PUT /v1/subscriptions/:id/redact` with `{"selectors": [...]}`; an empty list clears them). Set from the CLI with:

```sh
think subscribe redact-set <id> '$.user.email' '$.headers.x-real-ip'
think subscribe redact-set <id>   # zero paths clears all selectors for this id
```

Selector format is a strict JSONPath subset:

- ✓ `$.a.b.c` and `a.b.c` (the `$.` prefix is optional)
- ✗ Bare root `$` — rejected on purpose. The clear-all path is `redact-set <id>` with zero arguments; `$` would be a "looks like it worked but didn't" footgun.
- ✗ Array indices: `$.users[0].email`
- ✗ Wildcards: `$.users[*].email`
- ✗ Filters: `$.users[?(@.id==1)].email`
- ✗ Recursive descent: `$..email`

Selectors that don't parse are rejected before anything is stored — by `redact-set` locally and by the proxy route (400) — so a typo doesn't silently no-op. `redact-set` also keeps a local copy at `subscriptions.redact[<id>]` in `~/.config/think/config.json`, which `think subscribe show` lists alongside cursors and the proxy URL; that copy reflects what was last set from this machine, not necessarily what another operator set on the proxy.

> **Upgrading from 3.1.x or earlier:** selectors set with `redact-set` before this change were written only to the local config and never reached the proxy. Re-run `think subscribe redact-set <id> <selectors...>` for each subscription (with a proxy on this version) to apply them.

## Credentials

Connectors that hit external sources need credentials (GitHub PAT, Linear API key, etc.). 0.5.0 introduces a write-and-test surface for storing them encrypted at rest:

```sh
# Store (or rotate) a credential for a subscription.
curl -XPUT http://localhost:4823/v1/subscriptions/$SUB/credential \
  -H "Authorization: Bearer $THINK_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"credential":"ghp_..."}'
# → 204 No Content (no body, by design — leaks nothing about create vs update)

# Verify the stored credential against the source.
curl -XPOST http://localhost:4823/v1/subscriptions/$SUB/credential/test \
  -H "Authorization: Bearer $THINK_TOKEN"
# → 200 { "ok": true }   or  200 { "ok": false, "detail": "..." }
```

**No GET / list / read route exists.** Once stored, plaintext is reachable only inside the server process via the scheduler's per-poll lookup.

### Vault key

Encryption uses AES-256-GCM with a 32-byte key. Sourcing rules:

- **Production** (`NODE_ENV=production`): `THINK_VAULT_KEY` env var, base64-encoded 32-byte key. The server **refuses to boot** if the env var is unset under `NODE_ENV=production`.
- **Development** (`NODE_ENV` unset/`development`/`test`): the server generates a random 32-byte key on first boot and persists it to `~/.openthink/vault.key` with mode `0600`. Subsequent boots read the same file. Set `THINK_VAULT_KEY` only in production — setting it locally with the wrong shape will surface the env-path validation error rather than fall through to the dev file.

Generate a production key with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

If the dev key file gets corrupted or rotates accidentally: delete `~/.openthink/vault.key` and restart — the server regenerates and re-`PUT` of every subscription's credential brings the DB back in sync.

For the threat model, key rotation story, and recovery story, see [`SECURITY-serve.md`](../SECURITY-serve.md) in this package.

## Team-shared cortex (where proxy-curated memories land)

`think serve` publishes curated memories into a git-backed cortex on disk; the existing daemon push-debouncer commits and pushes them to whatever git remote the operator has wired up. The proxy does **not** own its own cortex-remote config — it reuses the same `cortex.repo` that the rest of the CLI uses, which means the operator setup is two commands run from the box running `think serve`:

```sh
# 1. Point this host at the shared HiveDB remote (a normal git URL — ssh:// or https://).
#    Writes `cortex.repo` into the user config and clones the repo to `~/.think/repo`.
think cortex setup git@github.com:anglepoint/hivedb.git

# 2. Create the team cortex. This pushes an empty `init: create cortex engineering`
#    commit on a new `engineering` branch, then sets the local working tree to that
#    branch so the push-debouncer's add/commit/push lands on it.
think cortex create engineering
```

After those two commands every `writeMemoriesForEvent({ cortexName: 'engineering', ... })` call inside `think serve` writes one JSONL line per memory into `~/.think/repo/engineering/000001.jsonl`, and ~500 ms later the push-debouncer fires `git add -- engineering && git commit -m "auto: N entries via daemon <ts>" && git push origin -- engineering` against `origin` (the URL from step 1).

> Note: `think cortex add <name> <url>` is not a real command — earlier internal docs sometimes used that phrasing as shorthand. The setup is `setup` (config-the-remote, once per host) followed by `create` (per cortex).

Verification — after the proxy ingests the first terminal event for that cortex you should see, against the bare HiveDB remote:

```sh
git -C <hivedb-checkout-or-clone> fetch origin
git -C <hivedb-checkout-or-clone> log --oneline engineering | head
# expect: an `auto: 1 entry via daemon …` commit on top of the
# `init: create cortex engineering` commit.

git -C <hivedb-checkout-or-clone> show engineering:engineering/000001.jsonl
# expect: one JSONL line per memory, with author="proxy" and
# origin_peer_id=<the proxy peer-id from think serve --peer-id ... or the
# auto-generated one in `~/.think/index/proxy_peer.db`>.
```

The end-to-end push path (cortex `setup` + `create` → `writeMemoriesForEvent` → push-debouncer → bare remote receives `auto:` commit) is pinned by `tests/serve/cortex-writer-push.integration.test.ts` (AGT-399); run it any time the push wiring is refactored:

```sh
cd packages/cli
npx vitest run tests/serve/cortex-writer-push.integration.test.ts
```

## Testing

```sh
npm test -w @openthink/think
```

No external dependencies — the suite stands up the Hono app in-process against a `:memory:` SQLite DB.

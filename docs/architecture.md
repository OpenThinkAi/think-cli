> This document describes how think is built as of 4.0: what the layers are, what an entry and a tag are, and what each command does to them. The CLI itself is the canonical surface; this captures the structure and the reasons. Earlier designs are in [`docs/history/`](history/).

---

# Architecture — memories, tags, resident daemon

## The idea

think gives agents memory that is searched by meaning and answered in well under a second. Four properties hold it together:

1. **Writing only stores.** A write appends the entry, embeds it on the machine and indexes it. No model is called, and no memory is ever rewritten, replaced or hidden.
2. **Recall is a search over everything.** It is semantic similarity search, weighted by relative recency. It is read-only.
3. **Tags record what was worth finding.** After a recall, the agent that ran it says which of the returned memories had real value. Each such mark is a tag: one search attached to one memory, kept in a local table. `think about` reads only that table and returns the memories tagged under similar searches.
4. **A resident daemon** holds the embedding model in memory. CLI calls talk to it over a Unix socket, so there is no cold start per call.

Three commands, one job each:

| Command | Who runs it | Reads | Writes |
|---|---|---|---|
| `think recall` | an agent | all memories | nothing on disk |
| `think tag` | an agent | the ids it is given | the tags table (the only writer; `think untag` removes) |
| `think about` | the hook; an agent or skill on purpose | the tags table, then memories by id | nothing |

Why tags and not a rewrite: what is limited is attention per question (a handful of results), not storage. Choosing a few entries per question loses nothing permanently. A rewrite that stands in for its original decides what matters once, before anyone has asked; think did that until 4.0 and it lost detail and hid entries that were not replacements. Most of a cortex is a log of things that happened, and a later event does not make an earlier one false.

Tagged memories are a shortcut, never a replacement. `think recall` always searches all memories regardless of tags.

## Words

| Word | Meaning |
|---|---|
| memory | What `think sync` writes: what happened. |
| event | What `think event` writes: a decision, deploy, incident or milestone. |
| search text | The string an agent passes to `think recall`. It is not the message the user typed. |
| tag | One row in a local table: one search attached to one memory. It holds the search text, its embedding, the memory id and the time. A memory can carry many tags. |

Nothing is stored as a link between memories, and nothing is stored as a named tag. Two memories are connected when similar searches have tagged both.

Two older senses of "tag" still appear in the code and CLI and are unrelated: a **topic** (`--topic`, and the `repo:<context>` topic `think retro` adds) is a label on an entry that syncs with it; a **provenance tag** says where a recalled entry came from.

## Architecture (five layers)

```
┌─────────────────────────────────────────────────┐
│  L5: Agent integration                          │
│  Claude Code hook + MCP server                  │
└─────────────────────────────────────────────────┘
                       ↕
┌─────────────────────────────────────────────────┐
│  L4: CLI (think command)                        │
│  Thin client. Spawns or finds daemon.           │
└─────────────────────────────────────────────────┘
                       ↕ (Unix socket / JSON-line)
┌─────────────────────────────────────────────────┐
│  L3: Daemon (resident process)                  │
│  Embedding model resident, vector search,       │
│  sync loops, each session's searches            │
└─────────────────────────────────────────────────┘
                       ↕
┌─────────────────────────────────────────────────┐
│  L2: Local index (SQLite, per-cortex)           │
│  ~/.think/index/<cortex>.db                     │
│  Rows + embeddings + seq numbers, derivable     │
│  from L1. Plus the tags table, which is not.    │
└─────────────────────────────────────────────────┘
                       ↕
┌─────────────────────────────────────────────────┐
│  L1: Storage (git-backed JSONL, per-cortex)     │
│  ~/.think/repo/  (branch per cortex)            │
│  Canonical, append-only, syncs across peers.    │
└─────────────────────────────────────────────────┘
```

**Invariants:**

- **L1 is the only source of truth for memories.** L2's copy of them is purely derived; deleting it rebuilds. The one exception is the `tags` table, which is local-only state beside the memories: it is not in L1, so deleting the index file deletes the tags, and `think reindex --force` leaves them in place.
- **L1 is the only thing that syncs.** Vectors are recomputed locally per peer. Tags never leave the machine.
- **Memories are never changed by reading or tagging.** Recall writes nothing to disk, and reads the tags table only when `recall.tagBoost` or `recall.tagRescue` is set. A tag never modifies the memory it points at.
- **Nothing is hidden.** Recall leaves out only deleted entries (and quarantined sources, by the trust-tier policy).
- **Per-cortex isolation** at both L1 (git branches) and L2 (separate SQLite files). Cross-cortex queries federate.
- **Older JSONL stays readable.** The schema only adds optional fields to L1; a peer running older code ignores fields it doesn't recognize.

## The entry model

Single unified L1 entry shape across all kinds:

```jsonc
{
  "id": "01ab...",                  // uuidv7 or deterministic
  "ts": "2026-05-12T19:00:00Z",
  "author": "Matt",
  "origin_peer_id": "2220...",
  "kind": "memory",                 // memory | event (retro on lines written before think 4.0)
  "content": "...",                 // stored exactly as written
  "topics": ["..."],                // from --topic, plus `repo:<context>` for `think retro`
  "supersedes": [],                 // written by think 3.x; read and reported, never acted on
  "compacted_from": null,           // written by think 3.x on a compacted entry; null otherwise
  "deleted_at": null                // soft-delete tombstone (`think delete`)
}
```

L1 entries migrated from the pre-daemon tool may carry `decisions` and `source_ids` fields; `think sync` never writes them. `think serve` does write `source_ids` on every entry it curates (the id of the source event, such as `github:owner/repo:pr:63:merged`), and each peer keeps them in its index so `think delete --source` can select by them. See [Legacy compatibility](#legacy-compatibility).

Two L1 line kinds are not entries: `delete-batch` and `restore-batch` name other entries by id and carry no `content`. A bulk `think delete` writes them, and a peer applies one by setting or clearing `deleted_at` on the rows it names. See [Bulk soft deletes](cortex-sync-protocol.md#bulk-soft-deletes).

### Kinds

| Kind | Semantics |
|---|---|
| `memory` | Freeform observation, the sync stream. |
| `event` | Notable thing happened: milestone, decision, incident. Events accumulate and do not conflict. |
| `retro` | Retired in think 4.0. Found only on L1 lines written earlier; every ingest path (pull loop, outbox replay, `think reindex`) and the daemon's `sync` store it as `memory`, topics kept. |
| `tombstone` | Not an entry: the erasure marker `think forget` writes, carrying only target `ids`. Peers delete the targeted rows and never re-ingest them. See [cortex-sync-protocol.md](cortex-sync-protocol.md#tombstones-in-l1-and-the-gitfs-adapters). |

No sub-kinds. Topics carry orthogonal structure when needed.

### L2 schema

```
memories (
  -- mirror of L1 fields:
  id, ts, author, origin_peer_id, kind, content, topics_json,
  supersedes_json, compacted_from_json, deleted_at,

  -- L2-only (derived):
  embedding BLOB,             -- Float32Array, 384-dim
  embedding_model TEXT,       -- model version that produced it
  activity_seq INTEGER        -- stable position from ORDER BY ts ASC, id ASC
)

tags (                        -- local only; never synced, never in L1
  id INTEGER PRIMARY KEY,
  query TEXT,                 -- the search text
  embedding BLOB,             -- the search text embedded once, as a whole
  embedding_model TEXT,
  memory_id TEXT,             -- indexed; one row = one search attached to one memory
  created_at TEXT,
  source TEXT                 -- 'live' | 'backfill'
)
```

The index also keeps tables and columns that think 3.x wrote and nothing reads any more (compaction links, superseded marks, the retro curator's tables). They are left in place; no migration drops them.

## Tags

A tag is one row: one search attached to one memory.

- **The key is the agent's search text**, never the user's message. Agents word searches very differently from the question they were asked, so keeping one kind of key means lookups compare like with like.
- **The search text is embedded once, as a whole.** One embedding per word would behave like several one-word recalls merged, and would lose the fact that the terms were asked together.
- **Tags are positive only.** There is no way to mark a memory as bad. A memory with no tag may be poor, never seen, or seen by an agent that skipped the step.
- **The agent that ran the recall judges.** It tags only the memories with real value for what it searched: not everything returned, and not everything relevant.
- **One tag carries little weight.** A memory gains standing in what `think about` returns as more similar searches tag it. Removal (`think untag`) and relative recency are the counterweights.
- **Tags are local.** No sync path reads or writes the table and a tag write queues nothing for the cortex. If tags go wrong they can be cleared and rebuilt from the memories, and each person's tagging stays their own.
- **A deleted memory's tags go with it.** `think forget` deletes the tag rows in the same step as the memory, and a peer does the same when it applies a forget it pulled, so the search text does not stay behind. A soft delete (`think delete`) keeps the tags; they count again if the entry is restored.

`source` says where a tag came from: `live` for one written in a session, `backfill` for one written by the one-off pass over past sessions ([backfill-tagging.md](backfill-tagging.md)). A backfill write never changes a live tag.

## CLI surface

```
# Writes
think sync "<content>" [--topic <t>]         # kind=memory
think event "<content>" [--topic <t>] [--at <date>]  # kind=event
think retro "<content>" [--topic <t>]        # kind=memory, plus topic repo:<git repo> (or --context)

# Reads
think recall "<search text>" [--scope active|accessible|all]
                             [--kind k] [--topic <t>] [--limit n] [--full]
                             [--since <ISO-date>] [--json]
think about "<search text>" [--limit n] [--threshold n]

# Tags
think tag "<search text>" <id>... [--source live|backfill]
think untag <id>... [--search "<text>"]
think untag --all [--search "<text>"] [--source live|backfill]

# Daemon lifecycle
think daemon start|stop|status

# Maintenance
think reindex [<cortex>]                     # rebuild L2 from L1 (tags are kept)
```

**`--scope` values:**

- `accessible` (default) — the cortexes named in `recall.cortexes`, or every local cortex when it is not set (any cortex whose L1 repo branch exists locally). `think about` and the hook search the same ones
- `active` — the active cortex only
- `all` — every local cortex, whatever `recall.cortexes` says

`-C <name>` searches that cortex only. It cannot be combined with `all`, and an unknown name is an error.

**Exact words:** an entry holding at least 30% of the search's words, weighted by how rare each is in its cortex, and at least one rare word (in at most 5% of that cortex's memories), is returned even below `recall.relevanceFloor`, and gains up to 0.15 on its similarity score. Words match whole: "nuts" does not match "walnuts".

**`--topic`:** Multiple `--topic` flags are accepted on a write; the entry carries all supplied topics (e.g. `think sync "..." --topic cli --topic daemon`).

**Recall output:** a first line `search: "<search text>"`, then the top 8 entries, grouped by kind, each with its date, a short id, kind, cortex provenance when cross-cortex, and its first 200 characters, or 2,000 in the agent-facing form (`--full` lifts the limit). A short id is the id's first eight characters, lengthened until no other live memory in any cortex `think tag` searches shares it, so every id printed can be passed to `think tag`. The agent-facing form (piped output, or `--for-agent`) wraps each entry in a `<recall-result>` envelope and ends with one line giving the `think tag` command with the search text filled in. The `search:` line and the tag line are think's own text and sit outside every envelope; the memory text inside is untrusted. `--json` prints one object, `{"search": "<search text>", "results": [...]}`.

**About output:** the tagged memories, in the same form whoever runs it, with no ids. What `think about` returns cannot be tagged: tags come only from a recall an agent ran. With nothing to return it prints nothing and exits 0.

**CLI success messages:** `think sync` prints the entry ID and a human-readable status line. The raw internal status string from the daemon is not exposed directly.

## Write path

The same for `think sync`, `think event` and `think retro`. Synchronous; the CLI waits about 10-30ms:

1. CLI sends a `sync` request to the daemon over the socket.
2. Daemon writes the entry to L1 immediately.
3. Daemon embeds the entry and inserts the L2 row with its embedding and `activity_seq`.
4. Daemon returns `{ entry_id, status: "stored" }`.
5. CLI prints success.

That is all a write does. No model is called, nothing is queued for later work, and no other entry is touched. The push loop then carries the L1 line to the cortex's backend.

A write made while the daemon is stopped goes to the cortex's L1 outbox and is indexed at the next daemon start.

`think retro` differs from `think sync` only in adding the `repo:<context>` topic. See [retro-locality.md](retro-locality.md).

## Read path: recall

Recall is vector math, retrieval and rendering. **No LLM at read time, and nothing written to disk.**

1. Daemon embeds the search text (~30ms via the resident model).
2. Federate across accessible cortexes (one query per cortex L2 file).
3. Per cortex: cosine similarity search, keeping the closest candidates. Metadata filters (`--kind`, `--topic`, `--since`) constrain the candidates before ranking.
4. Drop deleted entries, and entries from quarantined sources. Nothing else is left out: entries think 3.x marked superseded, compacted entries and the originals they were made from are all returned like any other.
5. Entries with the `repo:<context>` topic of the repo the caller is in get a small additive boost.
6. Pool the candidates from every cortex, apply recency, truncate to `--limit`.
7. If the request carries a session id, the daemon notes the search text and the ids returned against that session, in memory only (see [Sessions](#sessions)).
8. Render to CLI.

Relative recency: among the pooled candidates for a search (the closest `5 x limit`), the newest keeps its score, the oldest loses `recall.recencyDecay` (default 0.05), and the rest lose a share by their place in date order. Recency is relative to the other candidates, not age measured against today: a project untouched for a year still returns its own newest memories first. It settles close calls and does not outrank a clearly closer match.

By default recall does not read the tags table. With `recall.tagBoost` set above 0, a memory tagged under searches similar to the current one (at least `about.threshold` close) has that much added to its score for each distinct similar search, up to three. The boost changes the order of the matches and nothing else: the relevance floor is applied to the raw similarity first, so a tagged memory below the floor is still not returned, and an untagged memory is never removed. `recall.tagRescue` (off by default, and usable without the boost) changes the first part: a memory tagged under at least one similar search is then treated as an exact-word match is. It is fetched even when the vector search did not reach it, it is not held to the floor, and it competes on score for a place in the top `--limit`. A new memory can therefore always surface in recall and be tagged, however often older memories have been tagged.

## Read path: about

`think about` reads only the tags table, in two lookups:

1. Embed the search text. Keep the tags whose own search text is at least as close as the threshold (cosine 0.75 by default, `about.threshold`), and collect the memory ids they point at.
2. Fetch those memories by id.

It never searches the memories themselves, so a memory whose text matches but carries no tag is not returned.

Order: a memory tagged by more distinct similar searches comes first; ties go to the newer memory, relative to the others being returned, with no cutoff and no penalty on age; then the closer search. It returns at most five (`about.limit`, 1 to 50).

Skipped without error: a tag whose memory has been deleted or is not in the index (deletions also arrive from other machines); a tag embedded with a different embedding model than the current one (tagging the memory again re-embeds it); a memory from a quarantined source.

Nothing is written, and the search text given to `think about` is not noted against any session: only a recall an agent ran counts as a search.

## Tag path

`think tag "<search text>" <id>...` goes through the daemon, which embeds the search text.

1. Resolve every id against the live memories of the cortexes recall searches. Ids may be shortened and in any case. Each must match exactly one memory: an unknown id, or a shortened id matching several, fails the whole command and writes nothing.
2. Embed the search text once.
3. Write one row per memory into the index of the cortex that holds that memory. A row for the identical search text and memory already there has its time moved to now.

`think untag` deletes rows and needs no daemon. Neither command changes a memory or queues anything for sync.

## Sessions

The hook needs to know what the agent has searched for in the current session, and recall must not write to disk. So the daemon keeps a small record per session, in memory only:

- **Searches.** A recall that carries a session id (the CLI and the `think_recall` tool pass Claude Code's) notes its exact search text and the ids it returned. `session_searches` returns them.
- **Seen memories.** The ids recalls returned, plus the ids the hook injected (`session_seen`). `about` with a `session_id`, and `recall` with a `seen_session_id`, leave these out. Neither notes anything against the session for it.
- **Told once.** Which sessions have had the one-line "no recall has run yet" notice (`no_recall_notice`).

A session's record is dropped after six idle hours, and the daemon holds at most 500 sessions of 200 searches each. A daemon restart, including the one `think update` does, loses the records; the hook then has nothing to look up until the agent's next recall. That is accepted.

## Daemon

**Process model:**

- Single global daemon per user; one process serves all cortexes via a cortex parameter on every call
- Per-user socket at `~/.think/daemon.sock` (macOS/Linux) or localhost TCP on Windows
- Auto-start on first CLI call (CLI spawns detached and unrefs). The hook is the exception: it never starts the daemon
- Stays alive (restart cost = 1-2s model load + ~500MB resident memory)

**Requests (JSON-line over the socket):**

```
recall(query, opts)                  → entries[]
sync(cortex, content, kind, topics?) → { entry_id, status }
tag(query, ids, source?)             → what was written
about(query | queries, opts)         → memories tagged under similar searches
delete / delete_bulk / delete_restore / delete_batches
forget(id)                           → erase, and delete the memory's tags
session_searches / session_seen / session_compacted / no_recall_notice
status(cortex?)                      → health/state/last-sync
ping, shutdown
```

**Background loops:**

- **Push**: on any L1 write, debounce 500ms, then commit and push per cortex
- **Pull (polling)**: per cortex; more often while there is recent CLI traffic, less often when idle
- **Pull (subscribe)**: WebSocket connection to a `think serve` proxy for near-realtime notifications; on notify, fetch immediately. Falls back to polling if disconnected.
- **Embedding backfill**: after each start, embeds every live memory that has no embedding, one row at a time, stopping on shutdown and carrying on at the next start
- **Embedding prune**: clears the embeddings of deleted entries

No loop calls a model.

## Embeddings + vector search

- **Model**: `bge-small-en-v1.5` via `@huggingface/transformers` (33M params, 384-dim, MIT-licensed). Auto-downloaded + cached on first daemon start.
- **Pinned revision**: the pipeline loads `Xenova/bge-small-en-v1.5` at commit `ea104dacec62c0de699686887e3f920caeb4f3e3` (`EMBEDDING_MODEL_REVISION` in `packages/cli/src/lib/embed.ts`), not the moving `main` branch, so a later push to the model repo cannot change what installs download. Its model and tokenizer files are byte-identical to what `main` served before the pin, so existing vectors stay valid. transformers.js keys its cache by revision, so the first load after the pin downloads the files once more into a revision-specific cache path. Changing the revision is a deliberate act: confirm vector equivalence (or bump `EMBEDDING_MODEL_NAME` to force a reindex) in the same change.
- **Index**: `sqlite-vec` extension loaded into `better-sqlite3`. Sub-10ms cosine search up to ~100K vectors. Brute-force cosine in SQL is the fallback (handles up to ~50K with acceptable latency).
- **Determinism**: same model + same text = same vector. Vectors never sync between peers (always recomputed locally). Different peers running the same model produce equivalent indexes.

## Agent integration

Two surfaces, both talk to the same daemon:

1. **Claude Code `UserPromptSubmit` hook** — fires on every prompt and runs `think about` with the searches the agent has run in the session. It asks the daemon for the session's searches (the exact search text of each `think recall`, held in the daemon's memory), asks for the memories tagged under searches similar to the three most recent, and injects up to five of them via `hookSpecificOutput`, without ids, so an injected memory cannot be tagged. It does not search: it never calls recall, the user's message is not used as a search text, and it writes no tag. With no searches in the session, which is every session's first message, it has nothing to look up: on a substantial message (20 characters or more, trimmed) it injects one line saying no `think recall` has run yet, at most once per session (the daemon's `no_recall_notice` request remembers, in memory only, which sessions it has told), and otherwise nothing. The message is read only for its length and for how it starts: on one Claude Code or another agent sent (a finished background task, a subagent's report) the hook does nothing. It never injects a memory the session has already seen: one a recall in the session returned, or one it injected earlier. It passes the session id to `about`, which leaves those out, then notes what it injected with the daemon's `session_seen` request; the seen-list lives in the daemon's memory beside the session's searches. When nothing new is found it injects nothing. The seen-list resets when the session's context is compacted, since the agent has then lost what it had: `think hook install` also registers the same script for Claude Code's `SessionStart` event with the `compact` matcher, and on it the hook sends the daemon a `session_compacted` request, which forgets the injected ids and stops counting earlier recalls as seen; the searches are kept. So the hook does not stand in for recall, and the managed block says so: in hook mode its recall paragraph (`lib/recall-mode.ts`) tells agents to run `think recall` at the start of a session and before anything significant, and that the hook only adds memories tagged under searches already run.

   That is the default, `hook.mode` `tags`. With `hook.mode` `prompt` the hook runs recall with the user's message instead (20 characters or more, cut to 2,000) and injects up to five of the results that score at least `hook.minScore` (default 0.68), without ids. It passes the session as `seen_session_id`, so memories already seen are left out and the message is not noted as one of the agent's searches. It does not look tags up. When nothing scores high enough it injects nothing, or the no-recall line under the same once-per-session rule.


2. **MCP server** — exposes `think_recall`, `think_sync`, `think_tag` and `think_about` as tools. `think_recall` answers in the agent-facing recall form, with ids, and ends by saying to call `think_tag`; `think_tag` and `think_about` behave as the commands do, except that `think_about` answers in one line when nothing is tagged under a similar search.

By default the hook adds memories tagged under searches already run. In neither mode does it replace recall; a hook reacts to something that has already happened and cannot fire because the agent realised it needs something. For that, an agent or a skill runs `think about` or `think recall` itself.

Neither surface is required. A machine can run one, or none and have agents run `think recall "<topic>"` in a shell. The managed block `think init` writes tells agents two things about memory: run `think recall` at the start of a session and before anything significant, and run `think tag` with the search text and the ids of the few memories that had real value. Its opening paragraph also says which surfaces apply: it follows what is registered, or the `recall.mode` set with `think init --recall hook|mcp|cli`. `think doctor` asks only for the integrations the mode needs. The block does not tell agents to run `think about` after tagging: the tagged memories are already in that agent's context.

## Storage paths

- `~/.think/index/<cortex>.db` — L2, the per-cortex vector index (previously the pre-daemon tool's vector-index directory under a different name; a one-time migration on first launch renames the directory if the new one doesn't already exist, leaving a timestamped backup of the old copy when both exist).
- `~/.think/repo/` — L1, the git-backed canonical store.
- `~/.think/daemon.sock` / `~/.think/daemon.pid` — daemon lifecycle files.
- `~/.config/think/config.json` (or `$XDG_CONFIG_HOME/think/config.json`) — user config. Under a custom `THINK_HOME`, config instead lives at `<THINK_HOME>/config/config.json`.

## Upgrading an index to 4.0

Migrations are forward-only and run when the daemon or CLI first opens a cortex's index. Three belong to 4.0:

- **The tags table** is added. Memories are not changed.
- **Every hide is reverted.** The superseded marks think 3.x set are cleared on every memory and the hide proposals held for review are discarded, once, locally, without bumping `sync_version`. Hides were local to the machine that made them, so the revert is too. Entries hidden for more than 14 days had their embeddings cleared; the embedding backfill loop embeds them again.
- **Stored retros become memories.** `kind` is set to `memory` on every row stored as `retro`, once, locally; content and topics are untouched.

Each runs in one transaction, so an interrupted upgrade leaves the index as it was and the next start completes it.

## Mixed versions on a shared cortex

No minimum version is set for teammates.

- A 4.0 machine writes L1 lines of the same shape as before.
- A compacted entry written by a 3.x machine is an L1 line like any other, so it arrives as one more memory, beside the entries it was made from. No ingest path applies a pulled line's `supersedes` or `compacted_from` to the local index.
- A `retro` line written by a 3.x machine is stored as a memory.
- By default a 3.x machine compacts other people's entries as well as its own, so near-duplicate pairs keep arriving until that machine upgrades.

## Legacy compatibility

think's current write path is additive, not a hard break from what the pre-daemon tool wrote:

- L1 JSONL format is additive: new optional fields (`kind`, `topics`); older parsers ignore fields they don't recognize.
- On first launch against an existing L1 repo, entries with no `kind` field are treated as `kind: "memory"` and indexed into L2.
- **Recall behavior change (historical).** The pre-daemon tool's `recall` used full-text search (exact keyword match); the current `recall` is semantic vector search, with full-text search as the fallback (`--no-embed`). Since 4.0.0-rc.6 the semantic search also returns entries that contain the search's rarer words (error codes, names), whatever their similarity.
- L1 entries migrated from the pre-daemon tool may carry `decisions` and `source_ids` fields; the current write path never writes them and treats them as opaque.
- **The pre-daemon write tier itself was removed in `3.0.0`.** Every write command now produces a `memory` or an `event`, through the daemon; there is no other write tier. Its underlying table is left in place, read-only, so the one-shot migration (`think migrate-engrams`, and automatically on first daemon start) can rescue any row a pre-3.0.0 install left stranded there.

## Failure modes

| Failure | Behavior |
|---|---|
| Daemon crashes mid-write (after L1, before L2) | L1 durable; daemon catches up L2 by walking entries past last-indexed activity_seq. |
| Stale socket from prior crash | Connect health-check; if dead, unlink and rebind. |
| Multiple simultaneous CLI processes | Second connects to existing daemon. No contention. |
| Embedding model corrupted/missing | Re-download on startup; fail loudly if unavailable. |
| Git push fails (network out) | Write succeeded locally; push deferred to next interval. Mild eventual-consistency. |

## Removed in 4.0

| Removed | What it was | Now |
|---|---|---|
| Write-time compaction, and `think compaction` | After a memory was written, a model rewrote it into one line, and recall returned the rewrite in place of the original | A write only stores. Originals are always returned |
| Hiding (supersession), and `think supersession` | A model could mark older memories as replaced, and recall left them out | Nothing is hidden. Existing hides are reverted on upgrade |
| `think expand` and the `think_expand` tool | Showed which entries a compacted entry was made from | `think recall` |
| Retros as a kind, their write gate and dedupe check | A separately stored kind of guidance note | `think retro` writes a memory with a repo topic |
| Retro curation, `think curate-retros`, `think retro-migrate`, `think retro-usage` | Scheduled merging, promotion and relegation of retros, and reports on them | Recall ranks every memory the same way |
| `think brief` | Showed a repo's retros at the start of a task | `think recall`, and `think about` |
| Recall in the hook | The hook ran recall with the user's message on every prompt | The hook runs `think about` with the session's searches |

## Out of scope (deferred)

- **Dropping tables nothing reads.** The legacy write-tier table and the 3.x compaction, supersession and retro-curation tables and columns stay in the index.
- Shared tags, and a minimum think version for teammates. Both were considered and dropped: tags are personal on purpose.
- Negative marks on memories.
- Keeping a session's searches across a daemon restart.
- Windows support hardening beyond basic compatibility
- Federated search across remote peers in real-time (current design retrieves from local L2s only)
- Topic canonicalization / clustering
- Multi-user daemon on a single machine

# Changelog

## [Unreleased]

## [4.0.0-rc.9] — 2026-12-29

### Added

- **`recall.tagRescue`: recall can bring back a tagged memory from below the relevance floor.** Off by default. With `think config set recall.tagRescue true`, a memory tagged under a search similar to the current one is considered however low its own similarity is, as a memory holding the exact words already is. It is then ranked by score with the rest, so it is not certain to be shown. It works alone or with `recall.tagBoost`.
- **`hook.mode prompt`: the prompt hook can search with your message.** Off by default: the hook still looks up tags with the searches the agent has run. With `think config set hook.mode prompt` it runs recall with the message you typed and adds up to five memories the session has not seen that score at least `hook.minScore` (default 0.68). Messages under 20 characters are skipped, and the message is not counted as one of the agent's searches.

## [4.0.0-rc.8] — 2026-12-29

### Added

- **`recall.tagBoost`: recall can favour memories tagged under similar searches.** Off by default. Set it (for example `think config set recall.tagBoost 0.05`) and a memory tagged under searches close to the current one has that much added to its score for each distinct similar search, up to three. "Close" is `about.threshold`, as for `think about`. It changes the order of the matches only: a tagged memory below the relevance floor is still not returned. In a replay of a month of real searches, returned memories that carried tags from similar earlier searches were useful about four times as often as those that did not.

## [4.0.0-rc.7] — 2026-12-29

### Fixed

- **The `think_recall` tool returns 5 entries when no limit is given**, as its description says. It returned up to 20.

## [4.0.0-rc.6] — 2026-12-28

### Changed

- **`think recall` returns entries that contain the exact words you searched for.** Similarity alone scores one word against a long memory low, so a search for a name could return none of the memories that mention it. Entries holding at least 30% of the search's words, weighted by how rare each is, and at least one rare word, are now returned below `recall.relevanceFloor` and rank higher. The floor itself is unchanged.

### Fixed

- **`think recall -C <name>` searches that cortex.** The flag was ignored: recall searched `recall.cortexes`, or the active cortex with `--scope active` or `--no-embed`, and said nothing. An unknown name is now an error, and so is `-C` with `--scope all`, which used to run; drop one of the two from any script that passes both.
- **`think long-term` commands use `-C <name>`.** They read and wrote the active cortex whatever it said. An unknown name is an error.
- **"No entries matched" names the cortexes in `recall.cortexes`** when those were searched, not the active one.

## [4.0.0-rc.5] — 2026-12-19

### Added

- **`recall.cortexes`** names the cortexes `think recall`, `think about` and the prompt hook search by default, so a small cortex of memories can be what agents read while larger ones stay available. `--scope all` searches every local cortex, and `-C <name>` one of them. `think config set recall.cortexes all` clears it.
- **`think event --at <date>`** records when something happened, if not now.

### Changed

- **The block `think init` writes no longer asks agents to keep a work log.** It tells them to write with `think event` when the user asks them to remember something or when it would still matter months from now, and not to record commits, pushes, deploys or progress. `think init --minimal` changes with it: agents write only when you ask them to remember something, where it used to log every shipped change. `think update` refreshes blocks already in place. `think sync` still works.
- **Agents see up to 2,000 characters of each recalled memory, not 200.** People still see the first 200; `--full` shows everything.
- **`--scope all` is no longer the same as `accessible`** when `recall.cortexes` is set. The `think_recall` tool accepts it too.

### Fixed

- **A memory of several lines stays inside its `<recall-result>` wrapper.** Text after the first line break was printed outside it, where an agent could take it for think's own words.

## [4.0.0-rc.4] — 2026-12-19

### Changed

- **Recall's recency is relative to the other matches for the search, across all cortexes.** It used to be counted within each cortex, so the last notes of every dormant cortex came back on almost any search, while entries in a busy cortex lost half their weight within hours. Now the newest of the closest matches keeps its score, the oldest loses `recall.recencyDecay`, and the rest fall in between.
- **`recall.recencyDecay` means something else.** It is now the most that age can take off a similarity score, not an exponential rate. The default is still `0.05` and `0` still turns recency off. If you set another value, choose it again: candidates mostly score between 0.6 and 0.8, so 0.2 or more makes recency outrank similarity.
- **The prompt hook looks up the session's three most recent searches, not twenty.** Older searches kept adding memories for subjects the session had left.
- **The prompt hook adds nothing to automated messages**: a finished background task or a subagent's report.

## [4.0.0-rc.3] — 2026-12-09

### Added

- **`think serve purge --before <date>`** deletes proxy event rows ingested before a date, curated or not.
- **`docs/tuning-tags.md`**: how to measure whether tags are helping on a machine, what can be changed, and how to experiment without touching real memories.

### Changed

- **The `think serve` proxy no longer keeps raw connector payloads forever.** After every scheduler tick it clears the payload of each curated event (the row stays, so re-emitted ids are still deduplicated) and deletes uncurated events older than `THINK_EVENTS_RETENTION_DAYS` days (default 30; `0` keeps them forever). For a Slack huddle or a meeting the payload is the verbatim transcript. **On upgrade, the first tick clears every existing curated payload and deletes uncurated rows older than 30 days**; set `THINK_EVENTS_RETENTION_DAYS=0` beforehand to keep uncurated rows, and back up the proxy DB first if you need the old payloads. `GET /v1/events` now returns `payload: null` for a curated row. See [Event retention](packages/cli/docs/serve.md#event-retention).

### Fixed

- **`think export -o <file>` writes the bundle readable by you only (mode 0600).** The bundle holds every exported entry in full and this machine's peer id, in plaintext. A file that already existed with wider permissions is tightened.
- **`.nvmrc` selects Node 22**, matching the `node >=22.5.0` requirement. It said 20.
- **The MCP server's log no longer records recall search text.** It logs the length of each search instead, since the text can name people or private work.
- **`think config set cortex.llm.providers.<name>.apiKey` warns that the key stays in shell history** and points to `apiKeyEnv`.

## [4.0.0-rc.2] — 2026-12-02

### Fixed

- **`think update` checks that the install worked.** After npm finishes, it checks that the package is installed at the expected version and that the `think` command and its entry point exist. If any of that is missing, or npm itself failed, it says what is wrong, prints the command that recovers (`npm install -g @openthink/think@latest`) and exits non-zero. Before, a failed install could exit 0 and print nothing, leaving no `think` installed (#132).
- **`think config set recall.recencyDecay` works.** `think recall --help` tells you to run it, but `think config` refused the key. It takes a number, 0 or more; 0 turns recency weighting off.
- **`think recall --json` prints only JSON on stdout.** When recall falls back to keyword search, the note now goes to stderr. Text output is unchanged.
- **`think retro add` no longer names an old version** in its usage message.
- **The tag line `think recall` prints works for a search that starts with a dash.** It now puts `--` before the search text; without it, `think tag` read the text as an option and failed.

## [4.0.0-rc.1] — 2026-12-02

think 4.0: tags replace compaction and hiding. Writing a memory only stores it, and no memory is rewritten, replaced or hidden. An agent searches with `think recall`, records which results had real value with `think tag`, and `think about` brings those memories back for similar searches without a search. Retros and `think brief` are retired. It is a major version: it removes documented commands and changes what recall returns.

### Upgrading — behaviour changes

**What 4.0 does when you upgrade, without asking.** Nothing here needs a decision and no memory is deleted.

- **Every hide is reverted.** The first time 4.0 opens a cortex's index, a migration clears the superseded mark from every memory and discards the hide proposals a compaction held for review (`compaction.supersedes = hold`). Hides were local to the machine that made them, so the revert is too: nothing is synced. Entries hidden for more than 14 days under 3.x had their embeddings cleared; the daemon embeds them again in the background after it starts.
- **Stored retros become memories.** A migration sets every stored retro's kind to memory. Content and topics are untouched and nothing is synced.
- **Managed instruction blocks are rewritten.** `think update` (and `think doctor --fix`) rewrites every managed block to the new recall-and-tag text and removes the retro block from every `CLAUDE.md` and `AGENTS.md` it was written into, keeping the text outside the markers.
- **Each migration runs in one transaction**, so an interrupted upgrade leaves the index as it was and the next start completes it.

**What to do yourself.**

- Run `think hook install` again if you use the hook. It adds the registration that resets the seen-list after Claude Code compacts a session; `think doctor` warns until it is there.
- Fix scripts that parse `think recall` output (see the breaking list).
- Optional: tag existing memories from past Claude Code sessions with the one-off pass in `docs/backfill-tagging.md`. Until tags exist, `think about` and the hook return nothing.

**Breaking changes.**

- **Compaction is removed.** Nothing rewrites a memory after it is written, on any machine, and `think compaction` is gone.
- **Hiding is removed.** Nothing marks a memory as replaced, and `think supersession` is gone.
- **Recall returns more.** It hides nothing: an original and the rewrite a 3.x compaction made from it both come back, as do entries 3.x had hidden.
- **`think recall --json` changes shape** from a bare list to `{"search": "...", "results": [...]}`.
- **`think recall` text output changes**: a first line with the search text, and a short id on every entry line.
- **The `think_recall` MCP tool's answer changes** from a bulleted list to the agent-facing recall form with ids.
- **The hook no longer runs recall.** It injects the memories tagged under the session's searches, and nothing until the agent has run a recall.
- **Retros are retired.** `think retro` writes an ordinary memory, stored retros become memories, `think init --retro` writes nothing, and recall ranks them like any memory.
- **Seven commands are removed**: `think compaction`, `think supersession`, `think expand`, `think brief`, `think retro-usage`, `think curate-retros` and `think retro-migrate`. Each prints one line saying it was removed in 4.0 and exits non-zero. The `think_expand` MCP tool is removed with them.
- **Settings are retired** (the `compaction` block, the retro and curation keys, two recall ranking keys, three model-routing operations). They are accepted with a note, never refused; `think config set compaction.supersedes` no longer refuses an invalid value, and `think team show --json` no longer has `compaction` under `settings`.
- **Daemon requests are removed**: `expand`, `retro_migrate`, `compaction_retry`, `compaction_backfill_plan` and `compaction_run_one`. `status` no longer reports `compaction_queue_depth` or `compaction_permanently_skipped`, and the `sync` reply no longer carries `supersession_scheduled`.

**Teams on mixed versions.** No minimum version is needed. A 4.0 machine writes memories of the same shape as before and treats a rewrite or a retro written by a 3.x machine as an ordinary memory. A `think retro` written on 4.0 reaches a 3.x machine as a memory: its ordinary recall finds it (with its `repo:<context>` topic), but its `think brief` repo-lessons section and `--kind retro` do not. By default a 3.x machine also compacts other people's entries, so near-duplicate pairs keep arriving until that machine upgrades.

### Added

- **A local `tags` table in each cortex's index.** A tag is one row: a search text, its embedding and model, the id of one memory, when it was written, and whether it came from a live session or a backfill. A forward-only migration adds the table; an existing index upgrades in place and its memories are not changed. Tags never leave the machine: no sync path reads or writes the table, a tag write queues nothing for the cortex, and `think reindex --force` keeps the rows.
- **`think tag "<search text>" <id>...` records which recalled memories had real value.** It writes one tag per memory, keyed by the search text the agent passed to `think recall`, which is embedded once as a whole. Ids may be shortened as `think recall` prints them, in any case. Every id must match exactly one live memory: an unknown id, or a shortened id that matches several memories (they are listed), fails the whole command and writes nothing. Tagging a memory again under the identical search text moves that tag's time to now instead of adding a row. Each tag is stored in the index of the cortex that holds the memory. Tags are positive only: there is no way to mark a memory negatively. The write goes through the daemon, which embeds the search text.
- **`think untag <id>...` removes tags.** With memory ids it removes every tag on those memories; `--search "<text>"` narrows that to tags written under that exact search text. `--all` removes every tag in the cortex (the active one, or the one named with `-C`), `--all --source backfill` only the backfilled ones (`--source live` the live ones), and `--all --search "<text>"` clears one search text across the cortex. Ids resolve as they do for `think tag`. Memories are never changed, nothing is queued for sync, and the daemon is not needed.
- **`think about "<search text>"` returns the memories tagged under similar searches.** It reads only the tags `think tag` wrote: the search text is embedded and compared with the search texts of past tags, and the memories those tags point at are fetched by id. It does not search the memories themselves, so a memory nobody tagged is never returned however well its text matches; `think recall` is still the search. A memory tagged by more similar searches comes first, and between equals the newer memory comes first, with no cutoff and no penalty on age. It returns at most five memories (1 to 50), and a past search counts when its similarity to the search text is 0.75 or more; both are settings (`think config set about.limit <n>`, `think config set about.threshold <n>`) and flags (`--limit`, `--threshold`). The output is the same whoever runs it and carries no memory ids, so what it returns cannot be tagged. A tag whose memory has been deleted is skipped, as is a tag embedded with a different embedding model than the current one (tag the memory again to bring it back) and a memory from a quarantined source. With nothing to return it prints nothing and exits 0. It writes nothing.
- **The MCP server offers `think_tag` and `think_about`.** They send the same daemon requests as `think tag` and `think about` and answer with the same text. Where `think about` prints nothing when nothing is tagged under a similar search, `think_about` answers in one line that says so.
- **The daemon remembers each session's searches.** A recall that carries a session id (`think recall` and the `think_recall` MCP tool pass Claude Code's) notes its exact search text and the ids of the memories it returned against that session. The record is held in the daemon's memory only: nothing is written to disk, and a daemon restart (including the one `think update` does) loses it. A session's record is dropped after six idle hours, and the daemon holds at most 500 sessions of 200 searches each.
- **The hook says once when no recall has run in the session.** On a message of 20 characters or more (trimmed) in a session with no recorded search, the Claude Code `UserPromptSubmit` hook injects one line saying no `think recall` has run yet. A shorter message gets nothing, and a session is told at most once; after a daemon restart a session may be told once more. A session whose recalls carry no session id is told once even though it ran one. The message is read only for its length, never as a search.
- **`think past-recalls` lists the recalls agents ran in past Claude Code sessions.** It reads the session transcripts under `$CLAUDE_CONFIG_DIR/projects` (else `~/.claude/projects`; `--dir` names another folder or one transcript) and prints one JSON object per line for each `think recall` that returned memory ids: the search text, the ids still in the index, the assistant text that followed it up to the next user prompt (at most 4000 characters), and the session, time, working directory and transcript it came from. `--memories` adds each memory's text (`"memories":[{"id","text"}]`, each cut at 2000 characters). Ids no longer in the index are dropped, a recall with none left is skipped, and the same call copied into a resumed session's transcript is listed once. It calls no model, needs no daemon and writes no tags.
- **Backfill tagging: `think tag --source backfill` and `docs/backfill-tagging.md`.** The procedure is a one-off pass, run by an agent outside a live session, that tags existing memories from past Claude Code sessions: it lists past recalls with `think past-recalls --memories`, tags a memory only when the text that followed the recall shows the agent used it (few per recall, none when unsure), and writes with `think tag --source backfill`. It asks the user nothing and changes no memory. A backfill write never changes a tag written in a live session, running the pass again adds no rows, and a live `think tag` under the identical search text turns a backfilled tag into a live one. Backfilled tags are removed on their own with `think untag --all --source backfill`. `--source` defaults to `live`.
- **Daemon requests** for the above: `tag`, `about` (one search text, or up to 50 as `queries`, with an optional `session_id` that leaves out what that session has seen), `session_searches`, `session_seen`, `session_compacted` and `no_recall_notice`.
- **`think doctor` reports the removed commands in instruction files.** The retired-vocabulary check now also finds the seven commands 4.0 removed in `CLAUDE.md` and `AGENTS.md` text think does not manage, and says what to use instead. It reports and never edits.

### Changed

- **Breaking: writing a memory only stores it.** `think sync` (and a memory written by any other path, including one written while the daemon was stopped and indexed at the next start) is stored and embedded locally, and nothing else: nothing is queued, and no model is called. `think event` and `think retro` are the same. Nothing written reaches a model provider at write time; entries still sync to the cortex remote as before.
- **Breaking: recall hides nothing.** A memory that a compaction folded into a rewrite is returned by `think recall`, and so is the rewrite; a memory marked superseded by 3.x is returned too. Before, recall left both out unless `--full` or `--include-superseded` was given. Ranking by similarity and relative recency is unchanged. `--include-superseded` is still accepted, does nothing, and prints a one-line note; `--full` now only lifts the 200-character truncation. The `think_recall` MCP tool and the daemon's `recall` request return the same entries, and the daemon ignores `includeSuperseded` and `full` params.
- **Breaking: `think recall --json` prints one object holding the search text and the results.** The output was a bare list of entries; it is now `{"search": "<search text>", "results": [...]}`, on the daemon path and the keyword-search path alike. Each result keeps the fields it had before. A search with no match prints the search text with an empty `results` list.
- **Breaking for scripts that parse it: `think recall` shows the search text, each memory's id, and how to tag.** The response starts with a `search: "..."` line and every entry carries a short id after its date (the id's first eight characters, longer when another memory shares them; `?` for an id that is not made of UUID characters). The agent-facing form (piped output or `--for-agent`) ends with one line giving the `think tag` command with the search text filled in; it is left out when nothing matched. These lines sit outside the `<recall-result>` wrappers, and the keyword-search path prints the same. A short id is lengthened until no other live memory in any cortex `think tag` searches shares it, so every id recall prints is accepted by `think tag`. Recall still writes nothing to disk and does not read tags.
- **Breaking: the `think_recall` MCP tool shows the search text and each memory's id.** It used to answer with a bulleted list of first lines and no ids. It now answers with the agent-facing `think recall` response, and its last line says to call `think_tag` with that search text and the ids.
- **Breaking: the hook runs `think about` with the session's searches, and no longer runs recall.** On each user message the Claude Code `UserPromptSubmit` hook asks the daemon for the searches the agent has run in the session (the 20 most recent distinct ones) and injects the memories tagged under similar searches: up to five, in the form `think about` prints, without ids, so an injected memory cannot be passed to `think tag`. Before, it ran recall with the user's message and injected up to five loosely similar memories on every prompt. The user's message is no longer used as a search, the hook never calls recall and never writes a tag, and with no searches in the session it injects no memories. That is the first message of every session until the agent's first `think recall`, a session whose recalls carry no session id, and any session after a daemon restart.
- **The hook never injects a memory the session has already seen.** A memory that one of the session's recalls returned, or that the hook injected earlier in the session, is left out, and the hook's five places go to memories the session has not seen. When nothing new is found the hook injects nothing. The seen-list is held in the daemon's memory beside the session's searches and is lost with them.
- **The seen-list resets when the session's context is compacted.** After Claude Code compacts a session, the agent has lost the memories it had, so the hook may inject them again. `think hook install` now also registers the hook for Claude Code's `SessionStart` event with the `compact` matcher; on it the daemon forgets the ids the hook injected and stops counting the ids earlier recalls returned. The session's searches are kept. `think hook uninstall` removes both registrations, and `think doctor` warns when the hook is registered without the compaction one.
- **The hook no longer starts the daemon.** When the daemon is not running, the hook returns an empty result at once instead of starting the daemon and holding the prompt for up to 90 seconds. The next think command that needs the daemon starts it as before.
- **Breaking: `think retro` writes an ordinary memory.** `think retro "<text>"` stores a memory with the text exactly as written and the `repo:<context>` topic it added before (auto-detected from the git repo, or `--context`); its output says `stored memory`. The length floor, the junk-shape check and the near-duplicate fold are gone, so a short retro or a near-copy of an earlier one is stored like any memory; `--force` is accepted and does nothing. `think recall --kind retro` prints a one-line note and searches memories (add `--topic repo:<context>` for one repo). A retro written by a teammate on 3.x is stored as a memory when it is pulled, replayed from the outbox or rebuilt by `think reindex`, and a `retro` sent to the daemon or the `think_sync` MCP tool is stored as a memory too.
- **Breaking: recall ranks a retro like any memory.** Recall no longer adds a boost for a retro the 3.x curator promoted or takes a penalty off one it relegated, so every memory is ranked by similarity and relative recency alone. The `repo:<context>` boost for the repo you are in is unchanged and applies to any entry with that topic.
- **`think init` writes the recall and tag instructions.** The managed block tells agents to run `think recall` at the start of a session and before anything significant, and to run `think tag` with the search text and the ids of the few recalled memories that had real value, not all of them. What it adds about the hook and the MCP tool still follows what is registered or `recall.mode`. The block no longer teaches `think retro` or `think brief` and no longer describes compaction (nor does the minimal template, nor the prompt before `think init` writes). It does not tell agents to run `think about` after tagging.
- **Breaking: `think init --retro` writes nothing.** It prints that retros were retired in 4.0 and exits without writing; `--cortex` is ignored.
- **The daemon embeds memories that have no embedding.** After each start it embeds every live memory without one in the background, one row at a time, stopping on shutdown and carrying on at the next start. Its prune pass clears only deleted entries' embeddings.
- **`think forget` deletes the memory's tags** in the same step as the memory, and a peer does the same when it applies a forget pulled from another machine, so a forgotten memory's search text does not stay behind. A soft delete (`think delete`) keeps the tags, and they count again when the entry is restored.
- **`think update` follows the release-candidate channel.** On a release candidate such as `4.0.0-rc.1`, it checks that candidate's npm tag (`rc`) as well as `latest` and installs whichever is higher: the next candidate, pinned to that exact version, or the full release once one is out. A machine on a full release never looks at the candidate tag and is never moved onto one.
- **Retired settings are accepted with a note that they were retired in 4.0.** A `config.json` that sets one loads as before and think prints one line naming each; `think config set` writes it, exits 0 and says the same (as does `think config get`); a team document that sets one, with any value, is still applied, and `think team show` (and `--json`, as `retired`), the apply step and `think doctor` list it. The retired keys: every key under `compaction`; `cortex.pruneSupersededGraceDays`; `cortex.retroMinLength` and `cortex.retroNearDupThreshold`; `cortex.curationIntervalHours`, `cortex.retroRelegateAfterRuns` and `cortex.retroValueSignal`; `recall.qualityBoost` and `recall.qualityPenalty`. A `cortex.llm.operations` (or team `llm.operations`) entry for `compaction`, `supersession` or `retro-dedupe` routes nothing and gets the same note instead of the unknown-operation warning. Breaking only for scripts that relied on `think config set compaction.supersedes` refusing a value other than `apply`, `hold` or `off`, or on an invalid compaction value refusing a whole team document, and for scripts reading `think team show --json`, where `settings` no longer has `compaction`. `think team init` no longer writes a `compaction` block or a `supersession` route.
- **Help text.** `think recall` describes itself as searching memories and events, and its `--context` option as boosting memories with the `repo:<name>` topic. The `think delete` help says a bulk delete never selects events.
- **Docs.** The README, architecture, security, team settings and sync-protocol documents describe recall, tag and about. `docs/retro-locality.md` now describes what `think retro` does; the retro design it replaced is in `docs/history/`.

### Removed

- **Breaking: compaction.** Its queue, its model call, its daemon worker, its startup scan, its designated-compactor timer and its command are gone. A team that had one machine compact for everyone now compacts nothing. `think doctor` no longer has a compaction backlog check. Compacted entries written by an older version stay in the cortex and the index as ordinary memories.
- **Breaking: hiding, with `think supersession` and `think expand`.** Nothing proposes or applies a hide. The two commands that inspected hides and compaction links are removed, the MCP server no longer offers `think_expand`, and the dashboard's ask box searches with `think_recall` only.
- **Breaking: the retro dedupe check.** After a `think retro` write the daemon used to send the new retro and its most similar retros to a model, which could mark older retros superseded, delete the new one as a duplicate, and add up to four topics. That check and its model call are gone; a memory written by `think retro` carries only its `--topic` values and its `repo:<context>` topic.
- **Breaking: retro curation, with `think curate-retros` and `think retro-migrate`.** The daemon no longer runs its scheduled loop that merged, promoted and relegated retros.
- **Breaking: retro statistics, with `think retro-usage`.** Recall no longer records which retros it returned: it writes no row to the local usage log (`~/.think/usage.db`) and updates no recall count. Rows already in the log are deleted by the daemon's prune pass once they are older than `cortex.usageRetentionDays`.
- **Breaking: `think brief`.** It existed mainly to show a repo's retros at the start of a task. Use `think recall "<repo> <topic>"`, or `think about "<topic>"`.
- **The retro block in repos.** `think update` (and `think doctor --fix`) removes it and says how many files it removed it from.

### Not changed

- **Memories.** No memory's content is changed by the upgrade, by recall, or by tagging, and none is deleted. The shape of a synced entry is the same, so 3.x and 4.0 machines share a cortex.
- **The index keeps what 3.x wrote.** The supersession columns, the compaction-link table, the retro columns and the curator's tables stay as they are; nothing reads them. The daemon's `status` still reports `supersession_queue_depth`, always 0.
- **Syncing, `think event`, long-term events, `think delete` and trust tiers** work as before.
- **The LLM work that remains**: `think summary`, the dashboard, the long-term digest and `think serve`'s curation of connector events. Their routing and consent rules are unchanged.

## [3.11.1] — 2026-12-01

### Fixed

- **`think config set compaction.supersedes <apply|hold|off>` works.** 3.11.0 added the setting, but `think config set` and `think config get` answered "Unknown config key", so it could only be set by editing `config.json` by hand. A value that is not one of the three is refused and nothing is written.

### Not changed

- **The other `compaction.*` settings** (`startupBackfill`, `startupBackfillCap`, `designated` and the rest) are still set by editing `config.json`.

## [3.11.0] — 2026-12-01

Compaction can be told not to hide entries (think-cli#133).

### Added

- **`compaction.supersedes`: `"apply"` (default), `"hold"` or `"off"` (think-cli#133).** When a compaction decides its new entry replaces older ones, it hides them from recall on the machine that compacted. Until now that could only be held back on a `think compaction backfill` run, with `--no-apply-supersedes`; entries compacted as they were written always had their supersessions applied. The setting covers every compaction a machine runs: at write time, the startup and designated passes, `think compaction retry` and `think compaction backfill`. `hold` hides nothing and keeps each proposal for `think supersession list --proposed`. `off` hides nothing and keeps nothing. The compacted entry is written the same way in all three. A value think does not recognise is treated as `hold`, and reported in the daemon log when the daemon starts. A change takes effect on the next compaction, with no restart.
- **A team document can set it.** `compaction.supersedes` in `<cortex>/team.json` is the default on machines that trust the document; a local value wins. `think team show` and `think doctor` list it with the other team settings.
- **`think compaction backfill` says which mode it ran in.** With `hold` or `off` it prints a line before the run, and with `off` the summary says nothing was hidden in place of the two supersession counts.

### Not changed

- **The default.** Without the setting, compaction hides superseded entries as before.
- **`--no-apply-supersedes`** still records proposals for that run, including on a machine set to `off`.
- **Entries already hidden stay hidden.** The setting applies to compactions from now on. `think supersession revert` brings an entry back.
- **Retro supersession.** The check that retires a retro replaced by a newer one is a separate step and does not read this setting.
- **The model is still asked.** The compaction call is the same; with `hold` or `off` its supersession answer is recorded or dropped.

## [3.10.3] — 2026-11-30

Every model starts on the fast request form, so Claude Haiku 5.5 is no longer sent the
slow one (think-cli#131).

### Fixed

- **A model that accepts a forced tool call gets one, whatever its name (think-cli#131).** 3.10.1 and 3.10.2 guessed the request form from the model id, and sent every id they did not recognise as an older model the form built for models that refuse a forced tool call: tool offered, 4,096 extra `max_tokens`, thinking first. `claude-haiku-5-5` accepts the forced call and only refuses `temperature`, so it was made about 2.5 times slower per call with nearly three times the output tokens. No model id is looked at any more. Every model starts from a forced tool call with a `temperature`; a model that refuses one of those says so in its first answer, think drops that one setting, and the form built for thinking models is used only for a model that refuses the forced call.

### Added

- **`think doctor` says how the daemon is calling each model.** Once the running daemon has had to change a setting for a model, `llm-providers` adds a line such as `Request form: claude-haiku-5-5: forced tool call, no temperature`. A model not listed is on the starting form, or has not been called since the daemon started. The daemon's `status` RPC carries the same as `llm_request_forms`.

### Not changed

- **What is learned lasts until the daemon restarts.** The first compaction on each model after a restart can make up to two extra requests while it learns, which the API rejects without charge.

## [3.10.2] — 2026-11-30

Any model id can be set on an `anthropic` provider, including one released after this
build: think keeps no list of supported models (think-cli#129).

### Changed

- **think adapts its request to the model, one setting at a time.** 3.10.1 chose between two fixed request forms, so a future model that refused some other optional setting would have failed until think was changed. Now, when the API answers a compaction or supersession request with a 400 that names an optional setting think sent (`temperature`, `output_config` / effort, `tool_choice`, `disable_parallel_tool_use`), think turns that one setting off for that model, sends the request again, and remembers the result until the daemon restarts. The tool and the instruction to call it are always sent. A wrong first guess costs one extra call per setting, once; an error that names none of those settings is not retried.

### Not changed

- **Older models get the request they always got.** Haiku 4.5, Sonnet 4.6, Opus 4.6 and earlier still start from a forced tool call with a `temperature`. The id pattern behind that is only a first guess that saves a rejected call; it does not decide which models can be used.

## [3.10.1] — 2026-11-30

Compaction and supersession work on Claude Sonnet 5.5 and Opus 5.5, and a request the
provider refuses as invalid no longer costs entries (think-cli#129). Upgrade if an
`anthropic` provider of yours names one of the newer models: on 3.9.0 and 3.10.0 that
setting makes every compaction fail and marks the entries permanently skipped.

### Upgrading — behaviour changes

- **Recover entries skipped on 3.9.0 or 3.10.0.** If compaction ran against a model that refuses a forced tool call, its entries were marked `permanently skipped (retries-exhausted)`. **Do:** after upgrading, run `think compaction retry --reason retries-exhausted --dry-run` to count them, then without `--dry-run` to put them back in the queue.
- **A compaction on a newer model asks for more output tokens.** Those models think on every request, and thinking is billed as output. Requests to them carry 4,096 extra `max_tokens` and run at low effort (not configurable in this release). The token estimate from `think compaction backfill --dry-run` does not include thinking. **Do:** nothing; expect a higher output count than the estimate on those models.

### Fixed

- **Compaction and supersession work on models that reject a forced tool call (think-cli#129).** Claude Sonnet 5.5 and Opus 5.5 answer `tool_choice: {type: "tool"}` with a 400, and reject a `temperature`; both calls sent both, so every call failed. For those models, and for any model id this build does not recognise as an older one, the request now offers the tool with `tool_choice: auto`, tells the model to call it, sends no `temperature`, and asks once more if the model answers in text. Older models (Haiku 4.5, Sonnet 4.6, Opus 4.6 and earlier) get the same request as before. If the API rejects the form think chose for a model, think switches that model to the other form for the rest of the process.
- **A request the provider refuses as invalid no longer strands entries.** A 400 was retried four times and the entry then marked permanently skipped, although every entry would get the same answer. A 400 is now treated like a rejected key or an unknown model: the entry stays pending and the daemon log gives the provider's message. A 400 about the size of one request still skips that entry as a content fault.
- **The log line for a permanently skipped entry says how to recover it** (`think compaction retry --reason retries-exhausted`).

## [3.10.0] — 2026-11-30

Bulk `think delete`: hide entries by author, date and source in one reviewed, reversible
batch (think-cli#128). Upgrade every peer of a shared cortex before a bulk delete; older
peers do not apply one.

### Upgrading — behaviour changes

- **A bulk delete is not applied by peers on 3.9.0 or earlier.** `think delete` with `--author`, `--since`, `--until` or `--source` writes a new kind of line to the cortex (`delete-batch`), and `--restore` writes another (`restore-batch`). Older peers skip both: nothing errors, and the entries stay visible there. A peer that pulled a batch while it was older applies it only when it runs `think reindex` after upgrading. **Do:** upgrade every peer of a shared cortex before a bulk cleanup, and run `think reindex` on any peer that was behind when the batch was pushed. `think delete --id`, `--last` and `--match` on their own write the same line as before and are applied by every peer.
- **Peers keep the source ids of entries they pull.** The daemon's pull loop, and its replay of entries written while it was down, stored an empty `source_ids` whatever the cortex line carried, so entries written by `think serve` lost their source on every peer that pulled them. They are kept now, for entries pulled from this release on. **Do:** nothing for `think delete --source`, which also reads the cortex lines. Run `think reindex` if you want the index itself to carry the source ids of entries pulled earlier.

### Added

- **Bulk `think delete`: `--author`, `--since`, `--until`, `--source` (think-cli#128).** Select live memories by who wrote them, when, and where they came from (`--source github:` matches a prefix of any of an entry's `source_ids`), alone or together, and with `--match`. A bulk run never selects retros or events. It always shows what it selected first; then it asks, and without a terminal it needs `--yes`. A blank value is an error, never "everything". One run hides at most 10,000 entries, oldest first (`--limit` for fewer), and says how many are left.
- **`think delete --dry-run`.** The count, counts by author and by month, the date range and a sample of the entries a bulk run would hide. It changes nothing. `--dry-run`, `--yes` and `--limit` belong to a bulk delete only: with `--restore` or `--batches` they are refused and nothing is done, and `--force` is refused on a bulk run. A bulk selection that matches nothing exits 0; the single-entry `--match` still exits 1 when it matches nothing.
- **One batch per run.** The selected entries are hidden in one transaction and reach the cortex as one append and one push: a `delete-batch` line names up to 500 entries by id and does not repeat their text, so a cleanup of several thousand entries is a few lines. Peers apply each line in one transaction. Format: [`docs/cortex-sync-protocol.md`](docs/cortex-sync-protocol.md#bulk-soft-deletes).
- **`think delete --restore <batch-id>` and `--batches`.** A bulk run prints a batch id. `--restore` makes that batch's entries visible again here and on every peer that applied it, and `--batches` lists the batches this machine knows, with who made each, what it selected and whether it was restored. A restore leaves alone an entry that was deleted again after the batch, and cannot bring back one erased with `think forget`.

### Fixed

- **A `think serve` event with no id is refused.** Every memory the proxy writes names its source event in `source_ids`; an event with an empty id would have written an entry no cleanup could attribute. The proxy has always set the field. The empty lists seen on peers came from the pull-loop behaviour described above.

### Not changed

- **Soft deletes still travel only through the cortex's git branch.** As before, a cortex synced only through a folder or a hub does not carry `think delete` to other machines, single or bulk, nor a restore. `think forget` reaches every sync surface.
- **Existing entries are not rewritten.** Nothing backfills `source_ids` into cortex lines that lack them.

## [3.9.0] — 2026-11-30

An `anthropic` provider's `model` is now the model that is called (think-cli#127). Check
the behaviour change below before upgrading if any of your `anthropic` providers names a
model.

### Upgrading — behaviour changes

- **An `anthropic` provider's `model` takes effect, which can change what you are billed for.** Until now the setting was accepted and ignored: each operation sent its own built-in model whatever the provider said. A config like the example the README carried until this release, `"claude": { "kind": "anthropic", "model": "claude-sonnet-4-6" }` used as `default` or `fallback`, has been calling `claude-haiku-4-5` for compaction, supersession, retro dedupe, summaries and the dashboard. After upgrading, those operations call the model the provider names. **Do:** run `think doctor` and read the `Models:` line in `llm-providers`; remove `model` from a provider, or route an operation to a provider without one, wherever you want the built-in model back. The README example no longer sets a model on that provider.

### Fixed

- **Compaction, supersession and every other operation send the routed `anthropic` provider's `model` (think-cli#127).** The router built the Anthropic client without the provider's model, so routing compaction to a provider with `"model": "claude-sonnet-5-5"` still called `claude-haiku-4-5`, with no error or warning. A provider with no `model` keeps each operation's built-in model. `dashboard.digest.model`, being a setting for that one operation, still wins over the provider's model. A team settings selector `{ "kind": "anthropic", "model": … }` therefore now decides the model that is called, not only which provider is picked.
- **`think compaction backfill --dry-run` names the model that will be called.** It printed `claude-haiku-4-5` for any `anthropic` provider.

### Added

- **`think doctor` prints the model each operation will call.** With `cortex.llm.providers` configured, `llm-providers` adds a line such as `Models: compaction, supersession → sonnet (claude-sonnet-5-5); summary, dashboard → claude (claude-haiku-4-5, built-in)`.
- **`think doctor` warns about a model Anthropic does not know.** For each `anthropic` provider that names a model, doctor asks Anthropic's Models API whether the id exists and warns, naming the operations affected, when it does not. This needs `THINK_ANTHROPIC_KEY`; without a key the model is listed as not verified. A model is never swapped for another: a call to an unknown model fails, the daemon log says so, and the entry stays pending. Doctor checks that a model exists, not what it can do.

### Not changed

- **The dashboard's ask box does not go through a provider.** It uses `dashboard.ask.model`, or `claude-haiku-4-5`, whatever the `dashboard` operation is routed to.

## [3.8.0] — 2026-11-30

The managed block's recall paragraph now says what is true on the machine, and a team
that runs neither the hook nor the MCP server can choose CLI recall (think-cli#126).

### Upgrading — behaviour changes

- **The managed block's recall paragraph now matches what is installed (think-cli#126).** The work-log block used to tell every agent that context is injected by the hook and that the `think_recall` MCP tool exists. `think update` now rewrites that one paragraph on a machine where that is not true: only the hook registered, only the MCP server, or neither (the block then says to run `think recall "<topic>"` in a shell, and when). A machine with both registered keeps its block byte for byte. Registration is read per block: the global Claude Code files, plus the project files beside the block (`.claude/settings.local.json`, `.claude/settings.json`, `.mcp.json`), so a repo set up with `think hook install --project` keeps the hook paragraph while other repos on the machine follow the global files. When the paragraph changes, `think update`, `think doctor --fix` and `think init --recall` each print what it changed from and to, and why; `think doctor` says so before fixing. **Do:** nothing if the new text is right; run `think hook install` / `think mcp install` if an integration was meant to be there; or pin a mode with `think init --recall hook|mcp|cli`.

### Added

- **Recall mode: `think init --recall hook|mcp|cli` and `recall.mode` (think-cli#126).** A machine or team that runs neither the hook nor the MCP server can say so: `think init --recall cli` saves `recall.mode: "cli"` and writes a block that tells agents to run `think recall "<topic>"` in a shell before answering a question about a person, a ticket, a prior decision or whether something shipped, and before starting non-trivial work. An explicit mode wins over what is registered, applies to every registered work-log block, and is kept by `think update`; `--recall auto` clears it. With no mode set, the paragraph follows what is registered. There is no explicit hook-plus-MCP value: both registered with no mode set already gives that paragraph.
- **`think doctor` follows the recall mode (think-cli#126).** In `cli` mode the `claude-integration` check passes without the hook or the MCP server and reports the mode; it notes a hook that is still registered, because that hook still injects. In `hook` or `mcp` mode it asks only for that integration. With no mode set it behaves as before, and its warning now names the mode that matches what is registered: `think init --recall hook` or `--recall mcp` when only that one is, `--recall cli` when neither is. The check reports on the machine's global files; a project-scoped install is not something it looks for.

### Not changed

- **`think update` does not change the recall mode, and does not know whether a hook works.** It keeps `recall.mode` as set and reports a change to the recall paragraph. It cannot tell a registered hook that injects from one that silently does nothing: the 3.3.1 fix turned a hook that had never injected into a live one without any change to the block, and an update like that is announced in this changelog, not by `think update`.

## [3.7.0] — 2026-11-30

Team settings: a shared cortex can carry one settings document that each machine opts in
to (think-cli#123). Also fixes compaction's backlog scan on a machine with more than one
cortex, which 3.6.0's `think compaction backfill` depends on.

### Upgrading — behaviour changes

- **The startup backfill works again on a machine with more than one cortex.** It read a cortex's pages from the repo's working tree, which holds only the cortex that was checked out last, so for every other cortex it found nothing and compacted nothing (on one machine, since June). It now reads the cortex branch. Such a machine makes up to `compaction.startupBackfillCap` (100) compaction calls on each daemon start until its backlog is gone, as a single-cortex machine always has. **Do:** set `compaction.startupBackfill` to `"own"` or `"off"` first if you do not want that; `think doctor` shows the size of the backlog.

### Fixed

- **`think compaction backfill`, the `think doctor` backlog count and the designated compactor see every cortex.** In 3.6.0 they shared the working-tree read described above and reported nothing uncompacted for any cortex but the one checked out. They read `origin/<cortex>` as last fetched; an entry written on this machine is counted once it has been pushed.

### Added

- **Team settings carried in the cortex (think-cli#123).** A cortex can carry one settings document, `<cortex>/team.json`, so a team no longer needs a per-machine script to keep machines alike. It can set which of each machine's own LLM providers runs which operation (`llm.default`, `llm.operations`, `llm.fallback`, each as a provider kind and model), `compaction.startupBackfill`, a minimum think version, and an optional addendum of agent guidance. `think team init`, `validate` and `publish` write and store it; `think team show` shows it and where each setting on this machine comes from. Carried by the git and fs backends; the hub backend does not carry it. Reference: [`docs/team-settings.md`](docs/team-settings.md).
- **Applying is opt-in per machine.** Nothing from a team document is applied until that machine runs `think team trust`. `think team decline` records the opposite: not applied, and not mentioned again until the document changes. After that, changes are applied on `think update`, on daemon start and by `think team apply`. Local config overrides the document key for key. The document can only select among providers the machine already defines: it cannot carry a credential, an endpoint, a command, a path or LLM consent, and a document that tries is refused whole. A default that would send an operation off the machine is not applied on a machine that has not granted LLM consent. The minimum version only warns.
- **Team addendum for the managed block, pinned by hash.** `think team addendum show` prints the guidance text and its full SHA-256, and `think team addendum accept --hash <sha256>` accepts exactly that text: the whole 64-character hash is required and compared against the document as it is at that moment. It is then written, in its own marker pair naming the cortex, into the files that carry think's work-log block, and refreshed by `think update`. A changed addendum is not applied until it is accepted again. `think team addendum remove`, `think team untrust`, `think team decline`, or removing it from the document takes it out and leaves the file as it was.
- **`think doctor` check `team-settings`.** States, without a warning, that a team document exists and is not applied on this machine, or that it was declined. On a machine that trusted it, names the source of each setting (`from team settings` / `local override`) and warns when a team default is not in force, with the reason, when think is older than the team's minimum, or when an addendum is waiting for acceptance. `--fix` re-runs the apply step; it never trusts a document or accepts an addendum.
- **`think doctor` check `foreign-guidance`.** Reports think guidance in `CLAUDE.md` / `AGENTS.md` that sits outside think's managed markers and can contradict the managed block: a heading that names think or one of its commands, a "Work Logging" / "Team Context" / "Context Recall" section that mentions a think command, or an instruction to run `think recall`. It reports `file:line` and never edits. Guidance that is there on purpose can be accepted with `think doctor --ack foreign-guidance`; the check then stays quiet about that file until its flagged lines change.

### Security

- `SECURITY.md` gains "Team settings carried in the cortex": who can write the document (anyone with write access to the cortex; there is no owner role), what bounds it, and what the bounds do not cover.

### Not changed

- **Nothing is applied on a machine that does not run `think team trust`.** A cortex with no team document is unaffected. When a cortex does carry a document the machine has not trusted, `think update` and the daemon log mention it once per version of the document, and `think doctor` states it without a warning. `think team decline` silences both until the document changes.

## [3.6.0] — 2026-11-30

Compaction no longer strands entries when the LLM provider is down or misconfigured
(think-cli#120), and a backlog can be worked off deliberately with `think compaction
backfill` (think-cli#121). Read the behaviour changes below before upgrading a machine
on a shared cortex.

### Upgrading — behaviour changes

- **An unreachable compaction provider no longer marks entries permanently skipped (think-cli#120).** While the provider is down (connection refused, DNS failure, 5xx, 429), entries wait with `compaction_status = 'deferred'` and the daemon asks again after 30 seconds, doubling to 15 minutes. Before, every entry written during an outage used up its four retries in about 90 seconds and was skipped for good. **Do:** nothing. Entries skipped by an earlier outage do not come back on their own; run `think compaction retry --dry-run`, then `think compaction retry`.
- **The first daemon start after upgrading clears rows left `running`.** Every `queued`, `running` or `deferred` status is cleared at startup. The newest entries that were `running` or `deferred` go straight back in the queue, up to `compaction.startupBackfillCap` (100); the rest become pending and are reached by later starts or `think compaction backfill`. A machine that never granted LLM consent can hold thousands of `running` rows, one per entry written, because a refused compaction used to leave its row that way; `think doctor` shows the count. **Do:** nothing.
- **The startup backfill no longer revisits entries it has finished with.** It used to re-check the newest 100 raw entries on every start, including ones already found to need no compaction, so it never reached older entries. It now skips entries marked `completed` and entries another peer's compaction already covers (an L1 line naming them in `compacted_from`), and spends its cap of 100 on entries that still need work. A machine with a backlog will therefore make up to 100 compaction calls per daemon start until the backlog is gone. **Do:** nothing; `think doctor` shows the backlog.
- **An entry can no longer supersede a newer entry (think-cli#121).** A compaction's proposed supersession is rejected when the target was written after the entry being compacted. Write-time compaction is unaffected, since every candidate is older; this guards the startup backfill and `think compaction backfill`, where an old entry is compared against the whole index.
- **The startup backfill says when it compacts other authors' entries.** With the default `compaction.startupBackfill: "all"` nothing else changes, but the daemon log now names the other authors and how many of their entries were enqueued. **Do:** set `compaction.startupBackfill` to `"own"` or `"off"` if a daemon restart should not compact other people's entries.
- **Missing LLM consent or provider configuration leaves entries pending.** A compaction that could not run because consent was not granted, no provider was selected, or a provider lacked an endpoint or model used to leave the row `running` (consent) or burn its retries and skip it. A provider that answers 401, 403 or 404 (a rejected key, an unknown model) is treated the same way. The status is now cleared, so the entry is picked up once the setting is fixed and the daemon is restarted (under `compaction.startupBackfill: "own"` only this machine's entries, and under `"off"` not until `think compaction backfill` is run). The same applies while `compaction.enabled` is `false`: drained entries are no longer marked `completed`.

### Added

- **`think compaction retry` (think-cli#120).** Re-queues entries compaction permanently skipped. `--dry-run` counts them by reason and changes nothing; `--since <date>`, `--author <name>` and `--reason retries-exhausted|content-fault|unrecorded` narrow the set; `--limit <n>` caps how many are re-queued, oldest first. `unrecorded` selects entries skipped by a version before this one, which did not store the reason. Needs the daemon, and refuses to run while `compaction.enabled` is `false`.
- **`think doctor` reports the compaction backlog (think-cli#120).** A new `compaction-backlog` check counts, for each cortex, entries permanently skipped (by reason), rows stuck `running`, rows `deferred`, and raw entries not yet compacted, with how many of those are yours. It warns at 25 skipped, any stuck `running` row, 25 deferred, or 500 of your own entries uncompacted. It opens each index read-only and has no `--fix`.
- **`think compaction backfill` (think-cli#121).** Compacts raw entries that were never compacted, oldest first, one at a time through the daemon. `--since`, `--until` and `--author` select; `--limit` caps the run (default 100). `--dry-run` reports how many entries match, how many would pass the triage gate and reach the LLM, and an estimated token count for the configured provider, and changes nothing. think has no price data, so the estimate is in tokens. A run prints how many of the entries were written by other authors before it starts, stops at once when the provider is unreachable or after five failures in a row, and ends with a summary: compacted, triage-skipped, supersessions proposed and applied, failures.
- **Review mode for supersessions: `--no-apply-supersedes` (think-cli#121).** The run writes the compacted entries but hides nothing. Each proposed supersession is recorded on this machine, and `think supersession list --proposed` shows it with the entry it would hide and the entry that would replace it. `think supersession apply <id>` or `--all` hides the entries; `think supersession discard <id>` or `--all` drops the proposals. Proposals are local state (a new `supersession_proposals` table, migration 22), like supersession itself.
- **`compaction.startupBackfill` and `compaction.startupBackfillCap` (think-cli#121).** `startupBackfill` is `"all"` (default, as before), `"own"` (only entries written by this machine's author or peer id) or `"off"`. `startupBackfillCap` is how many entries a pass takes per cortex (1-10000, default 100). A value think does not recognise is reported in the daemon log; for `startupBackfill` it is treated as `"off"`, never as `"all"`.
- **Designated compactor: `compaction.designated` (think-cli#121).** Opt-in. A machine with `"designated": true` looks every `compaction.designatedIntervalMinutes` (default 15) for uncompacted entries by any author and takes up to `startupBackfillCap`, skipping a pass while the previous one is still running. Pair it with `compaction.enabled: false` on the other machines to run a cortex's compaction on one machine and one model. There is no lock or election: it is a per-machine setting the team agrees on.
- **Skip reasons are stored.** A permanently skipped entry now records `retries-exhausted` or `content-fault` in a new `compaction_skip_reason` column (index migration 22, automatic). `think status` points at `think compaction retry` when it reports skipped entries.

### Fixed

- **Rows stuck `running` are cleared.** A row left `running` by a daemon that stopped mid-run, or by a compaction refused for lack of LLM consent, stayed `running` for good. Startup now clears it (think-cli#120).
- **The same entry is never queued twice.** `enqueue` ignores an entry that is already queued, deferred or being processed, and the pipeline skips an entry that already has a compaction, so a retry or a restart cannot write a duplicate compacted entry.

## [3.5.0] — 2026-11-30

Two fixes to what `think serve` writes from GitHub events: the curator stops inventing
expansions for acronyms (think-cli#122), and a brief memory names its repository
(think-cli#124). Adds an optional glossary of real expansions. Upgrade `think serve` on
the proxy host; nothing changes for a machine that only reads and writes its own cortex.

### Changed

- **A brief memory for a GitHub event names its repository (think-cli#124).** On a proxy subscribed to many repositories a brief line read `PR 63 merged by …`, with nothing to say which repository. The proxy now puts `owner/repo#63` (or `owner/repo@1.4.0` for a release) in front of the line. The prefix is built in code from the event, so it is always present and correct, and it does not count toward `--max-words`. A leading "PR 63" from the model is dropped so the number appears once. Brief memories written before this change keep their old form. A bare `#757` inside a line still means that same repository.
- **Terminal-event curation no longer expands acronyms the source does not expand (think-cli#122).** `think serve` curated merged PRs and releases with a prompt that asked for "names, technical details, ..." and had no rule against guessing, so the curator made up expansions for team acronyms (one acronym picked up five different invented names). Both curation modes, full and brief, now tell the model to keep identifiers, product names, acronyms and abbreviations exactly as written, to expand one only when the event data or the glossary below gives the expansion, and not to invent facts; the full-mode request for specifics now reads "using only what the data states". Memories curated before this change are not rewritten, so invented expansions already in a cortex stay there.

### Added

- **`THINK_CURATION_GLOSSARY`: real expansions for the curator (think-cli#122).** Point it at a text file of `TERM = expansion` lines (`#` comments and blank lines ignored) on the proxy host. For each event, the entries whose term appears in the title or payload (whole word, case-sensitive) are given to the curator in a delimited block as the only expansions it may use for those terms. The file is read once at boot; limits are 64 KB, 500 entries and 200 characters per line, and malformed lines are skipped and listed once in the boot log. A set path that cannot be read stops `think serve` at boot with the variable named. Reference: [`packages/cli/docs/serve.md`](packages/cli/docs/serve.md#acronyms-and-the-curation-glossary).
- **`compaction.glossaryPath`: the same glossary for write-time compaction (think-cli#122).** The daemon's compaction call gets the matching entries from the file named by this config key, or from `THINK_CURATION_GLOSSARY` when the key is unset, with the same format, limits and matching. The file is re-read when it changes. An unreadable file logs one warning and compaction carries on without it.

## [3.4.0] — 2026-11-30

Lets a `think serve` GitHub subscription choose which event kinds it ingests and adds a
brief curation mode that writes one short line per event (think-cli#119). Also fixes
redaction of GitHub event payloads, which did nothing. Existing subscriptions keep every
event kind and full curation.

### Added

- **A GitHub subscription can choose which event kinds it ingests (think-cli#119).** `think serve` used to take all four kinds from every GitHub subscription: `pull_request.merged`, `pull_request.closed_unmerged`, `issue.closed` and `release.published`. A subscription can now name the ones it wants, with `--event-kinds` on `think serve subscribe` or `think subscribe add`. `THINK_GITHUB_EVENT_KINDS` (comma-separated) sets a proxy-wide default for subscriptions without their own list, which is the quick way to narrow an existing deployment. Unwanted items are dropped before their comments and reviews are fetched, so a filtered subscription also makes fewer GitHub API calls. An unknown kind name is rejected with the valid kinds listed, and an invalid `THINK_GITHUB_EVENT_KINDS` stops `think serve` at boot. A skipped item is not ingested later if the filter is widened.
- **Brief curation mode: one single-line memory per event (think-cli#119).** `--curation brief` asks the curator for exactly one line per event (what changed, who merged it, any ticket reference in the title or body) instead of several paragraph memories, and `--max-words` caps its length (5-200, default 30). Both limits are enforced on the model's output in code. In brief mode the `comments` and `reviews` fields are removed from the payload before the LLM call, so review discussion is neither narrated nor sent to the provider. `THINK_GITHUB_CURATION` and `THINK_GITHUB_CURATION_MAX_WORDS` set proxy-wide defaults for GitHub subscriptions. The mode can be set on a subscription of any connector kind.
- **`think serve set` and `think subscribe set` change a live subscription's settings in place (think-cli#119).** `think serve set <kind> <pattern>` on the proxy host, or `think subscribe set <id>` from a client, takes `--event-kinds`, `--curation` and `--max-words`; the value `default` clears a setting. The subscription's stored credential, poll position and redact selectors are untouched, where removing and re-adding it would have deleted the credential. Changes apply from the next poll with no restart. `think serve status` and `think subscribe list` show each subscription's own settings.
- **`PATCH /v1/subscriptions/:id` (think-cli#119).** The route behind `think subscribe set`. `POST /v1/subscriptions` accepts the same optional `event_kinds`, `curation` and `max_words` fields, and every subscription response now carries them (`null` when not set). Reference: [`packages/cli/docs/serve.md`](packages/cli/docs/serve.md#event-kinds-and-curation-mode).

### Fixed

- **Redaction now applies to GitHub events.** The GitHub connector stores each event's payload as a JSON string, so the baseline PII strip (email, phone, IP and GPG-shaped keys) and a subscription's own redact selectors were handed a string and removed nothing before the payload went to the LLM provider. The payload is now decoded first, in both curation modes, so those keys are removed as `SECURITY-serve.md` describes. The curator also receives a GitHub event's title, which it did not before.

### Changed

- **`think subscribe list` and `think serve status` gain a trailing settings column.** `think subscribe list` also pads `last_polled_at`. A script that splits these lines on whitespace sees one more field.

### Not changed

- **Existing subscriptions keep every event kind and full curation.** All three settings start unset, which resolves to every event kind and full curation. The proxy database gains three nullable columns on `subscriptions` through an automatic migration on the next boot. To use the settings against a remote proxy, upgrade `think serve` on the proxy host first: an older proxy ignores the new fields, and `think subscribe add` and `think subscribe set` say so.

## [3.3.1] — 2026-11-30

Fixes the Claude Code `UserPromptSubmit` hook, which has never injected context
(think-cli#118).

### Upgrading — behaviour changes

- **The hook starts injecting context.** If you ran `think hook install`, every Claude Code prompt of 10 characters or more now receives up to five recalled entries as `Relevant context from think`. Until this release the hook returned nothing, so this is the first time those entries reach the agent. **Do:** nothing to turn it on; `think update` is enough, with no need to re-run `think hook install`. Run `think hook uninstall` if you do not want per-prompt recall.

### Fixed

- **`UserPromptSubmit` hook reads the prompt from `prompt` (think-cli#118).** Claude Code sends the prompt in a field named `prompt`; the hook read `user_prompt`, treated every prompt as missing and wrote `{}`. It exited 0 with valid JSON, so Claude Code showed no error and `think doctor` passed. The hook now reads `prompt`, and falls back to `user_prompt` for anything that fed it the old name. The hook's tests now use the payload shape Claude Code documents; before, they used the same wrong field name as the hook.

### Changed

- **Injected entries carry their date.** Each line the hook injects is now `- 2026-11-19 [cortex] <content>` (the entry's own UTC date), so an agent can weigh an old entry against a newer one on the same topic.

## [3.3.0] — 2026-11-19

Adds `think forget`, a way to erase a memory on every peer (AGT-2331). Nothing changes
for existing setups; a cortex index gains one table through an automatic migration.

### Upgrading — behaviour changes

- **Hub sync reports when the hub can't take a forget.** After you run `think forget`, a sync against a hub without tombstone support (`think serve` before 3.3.0, or the hosted think-hub until it adds the route) prints `hub does not support memory tombstones yet` until the hub is upgraded. It is an error line only; the exit status is unchanged. The tombstone stays queued and goes out then. **Do:** upgrade the `think serve` hub; nothing else.
- **A hub token now carries delete rights.** Any holder of a `think serve` hub's bearer token can erase memories from the hub and from every peer that syncs through it, with no undo; before, a token could only add lines. **Do:** treat the hub token (and write access to a git remote or fs-sync folder) as delete rights. See `SECURITY.md`.
- **Peers keep a forgotten entry's text until they upgrade.** A peer on a version before 3.3.0 hides a forgotten entry but keeps its text in its index. **Do:** upgrade every peer, then run `think reindex` on any peer that pulled a forget while it was still on an older version.

### Added

- **`think forget <id>` (AGT-2331).** Removes an entry's text, embedding, search-index entry and compaction links from this machine, drops the entry from the outbox if it was never pushed, and sends a memory tombstone (`kind: "tombstone"`) that carries only the entry's ids. Peers on 3.3.0 or later remove their copy when they pull it, through the daemon pull loop, `think reindex`, or the git, local-fs and hub sync backends, and no sync path re-ingests a forgotten id. It also lists any compacted entries that summarise the forgotten one, since those keep their own text. Requires the daemon, like `think delete`.
- **Hub protocol: memory tombstones (AGT-2331).** `think serve` adds `POST` / `GET /v1/cortex-sync/tombstones`. A pushed tombstone deletes the hub's stored copy of the line, the hub refuses to store it again, and other clients pull the tombstone on their own cursor. The extension is optional and additive: older clients never call it and never see a tombstone, and newer clients degrade against an older hub as described above. Spec: [`docs/cortex-sync-protocol.md`](docs/cortex-sync-protocol.md#tombstones).

### Not changed

- **Git history is not rewritten.** The original line stays in the cortex's L1 files, the remote's git history, every clone and fs-synced folders until someone rewrites them by hand; [Forgetting a memory](docs/cortex-sync-protocol.md#forgetting-a-memory) describes how. `think delete` is still a soft delete whose tombstone line repeats the content.

### Documentation

- `SECURITY.md`, `docs/cortex-sync-protocol.md` and `docs/architecture.md` now agree on what deletion does: `think delete` hides, `think forget` erases from every index, and neither rewrites history. This replaces the statements that memory tombstones never travel through the sync backends (AGT-2338).

## [3.2.0] — 2026-11-12

A security-hardening release (the AGT-2333…AGT-2341 audit fixes). Most installs need
nothing beyond `think update`, but the changes below alter behaviour; check each against
your setup before upgrading.

### Upgrading — behaviour changes

- **Hub sync over plain `http:` is refused unless the host is loopback or Tailscale.** If `cortex.hub.url` is `http://<lan-host>:…` (as the BYO-hub guide used to show), sync stops with an error naming `cortex.hub.url`. **Do:** switch the url to `https://`, or reach the hub over its Tailscale address or MagicDNS name (`*.ts.net`).
- **The embedding model is pinned to a revision.** The first model load after upgrading downloads the ~130 MB model once more. Vectors are unchanged and nothing is reindexed. **Do:** nothing, unless you are offline or bandwidth-limited at first load.
- **Local usage telemetry ages out.** `retro_surfacings` rows in `~/.think/usage.db` older than `cortex.usageRetentionDays` (default 90) are deleted on the prune pass, so `think retro-usage` covers that window. **Do:** set `cortex.usageRetentionDays` to `0` to keep rows forever.
- **Docker (`think serve`): the compose file publishes the proxy on `127.0.0.1:4823` only.** It used to bind all interfaces, so other machines that reach the proxy directly lose access. **Do:** put a TLS reverse proxy (Caddy, nginx) on the host in front of `127.0.0.1:4823`, or reach the host over Tailscale/WireGuard.
- **Docker (`think serve`): least-privilege container, think's data under `/data/think`.** Compose now runs with a read-only root filesystem, all capabilities dropped and `no-new-privileges`, sets `THINK_HOME=/data/think`, and the runtime image no longer contains bun. **Do:** set up again any cortex you configured inside the container before this release (it lived in the old writable layer); add an explicit `--cap-add` (e.g. `CHOWN`) for one-off root maintenance through `docker compose run`.
- **`think subscribe redact-set` selectors live on the proxy now.** Selectors set with an earlier version only reached the local config. **Do:** after upgrading the proxy, re-run `think subscribe redact-set` for each subscription.

### Security

- **Proxy-curated memories now get the length cap and injection scan (AGT-2333).** `think serve`'s cortex-writer runs `validateEngramContent` on every memory the terminal-event curator produces before appending it to the team cortex, the same check `think sync` and peer pulls already run: content over 4,000 characters is truncated, and an injection-shaped match is logged to the server's stderr with the event id.
- **`think subscribe redact-set` selectors and the baseline PII strip now actually run (AGT-2337).** Both had been dead code since proxy-side curation replaced local polling. The proxy's terminal-event curator now strips baseline PII keys (email, phone, IP, GPG) and the subscription's selectors from the parsed payload before the LLM call. Selectors are stored on the proxy (new `PUT /v1/subscriptions/:id/redact`, column `subscriptions.redact_selectors`, added by an automatic migration); `redact-set` writes them there and fails non-zero if the proxy rejects them. Selectors set with an earlier version only reached the local config: re-run `think subscribe redact-set` for each subscription after upgrading the proxy. Redaction is by key path only; free text is not rewritten.
- **The hub sync adapter refuses plain-http hub urls off loopback and Tailscale (AGT-2341).** The cortex bearer token rides every hub push and pull, so `cortex.hub.url` must now be `https://`, or `http://` only to a loopback host (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`) or a Tailscale address (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`, `*.ts.net`). Anything else fails each sync with a clear error and sends nothing. **Behaviour change:** a peer configured with `http://<lan-host>:4823`, as the BYO-hub guide previously showed, stops syncing until its url is switched to https or a Tailscale address.
- **The embedding model is pinned to an exact model-repo commit (AGT-2341).** think loads `Xenova/bge-small-en-v1.5` at commit `ea104dac` instead of the moving `main` branch, so a later push to the model repo cannot change what installs download. The files are byte-identical to what `main` served, so vectors are unchanged and no reindex runs. transformers.js caches by revision, so the first model load after upgrading downloads the ~130 MB model once more.
- **Local usage telemetry is aged out (AGT-2341).** The daemon's scheduled prune pass now deletes `retro_surfacings` rows in `~/.think/usage.db` (which store recall query text) older than `cortex.usageRetentionDays` (default 90; `0` keeps rows forever). It runs on the prune cadence, so `cortex.pruneIntervalHours = 0` also stops it. `think retro-usage` reports only cover that window from now on.
- **The `think serve` container runs with least privilege (AGT-2341).** `docker-compose.yml` now drops all Linux capabilities, sets `no-new-privileges` and mounts the root filesystem read-only. Writable paths are the `/data` volume, a `/tmp` tmpfs, and a tmpfs over `/home/node`. **Behaviour change:** compose now sets `THINK_HOME=/data/think`, so think's config, cortex index and repo inside the container live on the `/data` volume and persist across container recreation; a cortex previously configured inside the container (in the old writable layer under `/home/node`) must be set up again. One-off root maintenance through `docker compose run` needs an explicit `--cap-add` (e.g. `--cap-add CHOWN` for the `/data` ownership migration). The image no longer ships the bun binary: the production install runs in a separate build stage and only `node_modules` is copied into the runtime image.
- **`docker-compose.yml` publishes the proxy on `127.0.0.1:4823` only (AGT-2340).** It had bound all interfaces. The proxy speaks plain HTTP with a static bearer token, and Docker-published ports bypass host firewalls such as ufw, so the token was on the wire to every network the host was on. **Behaviour change:** other machines can no longer reach the proxy directly; `docs/serve.md` describes exposing it through a TLS reverse proxy or Tailscale/WireGuard.

### Documentation

- `SECURITY.md` and `docs/serve.md` state plainly that, since 3.1.0, the Slack connector captures huddle transcripts verbatim with speaker names, sends them to the configured LLM provider, and that curated results stay in the shared cortex's git history; operators should tell huddle participants (AGT-2336).
- `SECURITY.md` names `@openthink/think` as the supported package, corrects the tombstone statements (`think delete` retracts through the daemon but does not erase history), and documents the events-table retention (AGT-2341).

## [3.1.2] — 2026-10-06

A security patch: the dependency pass below clears every open `npm audit` advisory
(18 → 0, including 1 critical and 9 high). No behavior changes; embeddings are
unchanged, so existing vector indexes stay valid.
The dependency changes themselves landed on main before this release cut, in
commit eb45221 (merged as 5e5ef26); this release only versions them.
`npm audit --package-lock-only` at the release head reports 0 vulnerabilities.

### Security

- **Dependency pass resolving every open `npm audit` advisory (18 → 0: 1 critical, 9 high, 8 moderate).** Semver-compatible fixes via `npm audit fix` for transitives under `@modelcontextprotocol/sdk`, `tsup` and `vitest` (`proxy-addr` IPv4-mapped IPv6 trust bypass, `fast-uri`, `nanoid`, `source-map-js`, `qs`, `ip-address`), plus raised floors on the direct dependencies still on advisory ranges: `undici` ^7.30.0 (ten advisories incl. the BalancedPool TLS-validation bypass and WebSocket DoS), `hono` ^4.13.13, `@modelcontextprotocol/sdk` ^1.32.1 and `vitest` ^4.1.11 (fixes `@vitest/mocker`).
- **`@huggingface/transformers` 4.2.0 → 4.3.1 (optional dependency, still pinned exact).** This closes the `adm-zip` (decompression-bomb bypass, SUID/SGID preservation), `sharp`/libvips/libheif/librsvg, `onnxruntime-node` and `sprintf-js`/`roarr`/`global-agent` advisories that the 2.5.1 pass left known-open, via `onnxruntime-node` 1.30.0 (`adm-zip` 0.6.1) and `sharp` 0.35.5. Embeddings for `Xenova/bge-small-en-v1.5` are unchanged (cosine 1.0 against 4.2.0 output), so existing vector indexes stay valid. The root `onnxruntime-web` 1.26.0 stable pin is kept.

## [3.1.1] — 2026-09-27

Two fixes, both detailed under Fixed below: `think retro` accepts `--silent` like `think sync`
and `think event` (#98), and the retro curator stops paying an LLM dedupe call every interval
for pairs it has already judged (#97).
The curator fix adds local schema migration v20, which runs automatically on first use.

### Fixed

- **The retro curator no longer re-judges dedupe pairs it has already judged.** The candidate pairs were rebuilt from every live retro on each run and no verdict was ever kept, so any cortex holding two similar retros paid an LLM dedupe call every curation interval (6h by default) indefinitely, even when nothing had changed in months. Verdicts, equivalent or not, are now stored per retro pair with a hash of each side's content (new local table `retro_dedupe_judgments`, schema migration v20). A pair is only sent again when a new retro forms it or either side's content changes, so a quiet cortex makes no dedupe call and logs `(no dedupe candidates: ...)` instead. The table is local curator state: it is not synced, and existing cortexes judge each live pair once more after upgrading. (#97)
- **`think retro` accepts `--silent`, like `think sync` and `think event`.** It rejected the flag with `unknown option '--silent'`, so an agent that appends `--silent` to all three write commands lost the lesson whenever a retro was chained after a sync with `&&`. `--silent` suppresses normal stdout output on both the daemon path and the daemon-down path; the daemon-unreachable note still goes to stderr, and errors (a daemon refusal, the quality gate) are still reported. (#98)

## [3.1.0] — 2026-09-21

One feature for anyone running `think serve` with the `slack` connector: huddles
are ingested as the real conversation rather than Slack's summary of it. CLI-only
installs are unaffected. A proxy picks it up when its pinned version is bumped —
`think update` does not move a deployment's pin.

### Added

- **Slack huddles are now ingested verbatim, with speakers, instead of as Slack's AI summary.** 2.1.0 assumed Slack auto-posts a `.vtt` into the channel when transcription is on. It doesn't: a huddle leaves only the AI "Huddle notes" canvas, so every real huddle was ingested at `fidelity: summary` — a few thousand characters of Slack's recap, with @mentions stripped, standing in for the conversation. The native `huddle_transcript` file was written off as unreachable because its download 302s for a bot token. Its text is reachable another way: the canvas carries `huddle_transcript_file_id`, and `files.info` on that id with `include_transcription=true` returns every utterance inline (`huddle_transcription.lines`, each with a `user_id`). The `slack` connector now follows that path on a huddle thread carrying the closing reaction, resolves speakers through `users.info`, and emits the same `Speaker: text` turns a `.vtt` produces, as `fidelity: verbatim`, `format: huddle_transcript`, plus a `speakers` list. On a 31-minute huddle that is ~27k characters of attributed dialogue (210 turns) against a 4.3k-character summary.
  - **No new scopes.** `files:read` covers the transcript and `users:read` the names; without `users:read` turns are attributed by raw user id rather than dropped.
  - **Degrades to the old behaviour.** `include_transcription` is undocumented (it is what Slack's own client sends). If it returns nothing or errors, the connector falls back to the canvas summary exactly as before. A rate limit is the one failure that propagates, so a throttled poll retries instead of permanently recording the summary for that huddle.
  - **Not retroactive.** The event id is still keyed on the canvas file, so a huddle already ingested as a summary is the same episode and is not re-ingested.

### Documentation

- **`docs/serve.md` gains a "Slack huddles and meeting transcripts" section** and its Slack scope list is corrected: huddle capture needs `files:read`, `canvases:read` and `users:read`, none of which were listed (`users:read` was described as a future option). `think serve subscribe slack` prints the same corrected list.
- The registered-connector list now includes `linear` and `meeting`, which were shipped but undocumented there; `SECURITY.md`'s connector lists gain meeting transcripts and say plainly that huddle and meeting payloads are verbatim speech.
- Comments in the `slack` connector that still described the 2.1.0 assumptions (Slack auto-posting a `.vtt`, user resolution being out of scope, one event per thread) now describe what the code does.

## [3.0.1] — 2026-09-18

Patch release for two follow-ups from the 3.0.0 rollout, both below: `think config
set`/`get` gain the `cortex.llm.*` provider keys (Added), and `think doctor`'s
repo-index check stops failing on routine plumbing lag (Fixed). Nothing else
changed. Installs itself at each machine's next session via `think update`.

### Added

- `think config set`/`get` now accept `cortex.llm.providers.<name>.<leaf>`
  (`kind`, `endpoint`, `model`, `apiKey`, `apiKeyEnv`, `offMachine`,
  `ctxBudget`, `timeoutMs`, `disableThinking`), `cortex.llm.fallback`, and
  `cortex.llmConsent`, creating intermediate objects and validating each leaf
  (e.g. `kind` must be `openai`/`anthropic`, `endpoint` must be an
  `http(s)://` URL, `fallback` must name a registered provider or `"skip"`).
  Previously any `cortex.llm.*` key was rejected with "Unknown config key",
  forcing a hand-edit of `config.json` to point at a different model
  (AGT-1327).

### Fixed

- `think doctor`'s repo-index check no longer fails on routine plumbing lag.
  The daemon's L1 writer advances HEAD every few seconds and by design never
  touches the index, so on a busy machine the check used to fail permanently
  and `--fix` "didn't stick" — the very next append re-staled it. The check
  now only warns (fixable) when a genuine in-flight worktree append is
  actually at risk on top of the stale index; a bare lag with nothing to
  restore is a pass, since nothing commits it and it self-heals on the next
  checkout (AGT-1299). (AGT-1326)

## [3.0.0] — 2026-09-18

Promoted to the `latest` npm dist-tag: `npm install -g @openthink/think` and
`think update` now install `3.0.0` by default (`latest` had stayed on `2.6.1`
since `3.0.0-rc.1` shipped under the `rc` dist-tag). This entry folds in
everything from `3.0.0-rc.1` below plus the one fix that landed on top of it
(AGT-1325 — see Breaking), since this is the entry most people will read
first and it shouldn't send them to the rc entry to get the whole picture.
Closes [#95](https://github.com/OpenThinkAi/think-cli/issues/95).

### Breaking

Every command and flag the v2 engram tier depended on is gone, and — as of
this release — removed the same way: think's command parser prints a
one-line pointer to the replacement and exits non-zero, whether what you
typed was a removed flag on a command that still exists or a removed command
outright. (During the `3.0.0-rc.1` release candidate a removed *command*
instead fell through to commander's generic "unknown command", with no
pointer to a replacement — `think curate` mentioned nowhere that
`think curate-retros` was the surviving, different command. AGT-1325 closed
that gap before this promotion, so `3.0.0` has no asymmetry left between the
two removal kinds.)

The one place still worth calling out by name: `think curate` is removed,
but `think curate-retros` is a *different* command that stays (retro
curation never touched engrams) — the `curate` pointer names it explicitly.

| Removed | Use instead |
| --- | --- |
| `think sync -d` / `--decision` | `think event "Decided …"` |
| `think sync --context` | `think event` |
| `think sync -e` / `--episode` | `think event` |
| `think log` | `think sync` |
| `think curate` (incl. `--episode`, `--consolidate`) | nothing — the tier it curated is gone. `think curate-retros` is a different command and stays. |
| `think monitor` | `think recall` / `think memory` |
| `think curator edit` / `show` | nothing — there is no curator prompt to guide. |
| `think migrate-data` | `think doctor` reports anything still to migrate; `--fix` migrates it. |
| `think cortex auto-curate` / `auto-sync` | nothing — the daemon syncs on its own. |
| `think recall --engrams` | `think recall` (it searches everything) |
| `think subscribe poll --legacy-engrams` | `think pull <team-cortex>` |
| `think init --block-version` | `think init` — there is one template now. Whatever version an existing `CLAUDE.md`/`AGENTS.md` block was written with, self-heal rewrites it to the single template on the next `think update` (see Upgrading below) — no manual migration. |

Nine `cortex.*` config keys that only the removed write tier read
(`curateEveryN`, `engramTTLDays`, `curatorPromptCharCap`, `selectivity`,
`granularity`, `maxMemoriesPerRun`, `confirmBeforeCommit`, `idleWindowMinutes`,
`staleWindowMinutes`) are now inert — setting one is not an error, and think
prints one advisory line naming the ones it finds rather than rewriting your
config file.

Full detail on every removal, and what each command's replacement looks like
day to day, is in the [Removed](#removed) section below and in the README's
[Upgrading to 3.0](README.md#upgrading-to-30) table — the two agree.

### Upgrading

`think update` always installs `@openthink/think@latest` and crosses majors,
so this release reaches every teammate at their next session with no extra
step — whether their machine is on `2.x` or already on `3.0.0-rc.1`. A
machine already running the rc upgrades exactly like any other release (the
version-comparison fix in AGT-1324 treats a prerelease-to-release step the
same as any other forward move; it does not need a manual reinstall or a
different flow).

No prompt, no flag. On the first `3.0.0` daemon start (and via
`think doctor --fix`), think:

- **Reaps the retired LaunchAgents** — unloads and deletes every
  `ai.openthink.curate.*` and `ai.openthink.sync.*` job, matched by label
  across every `THINK_HOME` on the machine, not just the current one.
- **Migrates stranded rows** — every engram row the pre-daemon write path
  left in a table nothing reads is re-submitted through the normal write
  path: rows carrying decision text become events, the rest become
  memories, each keeping its **original timestamp** so recall ranks it where
  it belongs rather than as today's news. See the migration note below for
  what this looks like on a shared cortex.
- **Refreshes managed blocks** — every `CLAUDE.md` / `AGENTS.md` block think
  has a record of is rewritten to the current template, so agents stop being
  taught commands and flags that no longer exist.

The next interactive `think` command prints a one-time summary of what was
healed.

For anything self-heal cannot do unattended:

```bash
think doctor           # report
think doctor --fix     # apply the safe repairs, then re-run the checks
think doctor --json    # one JSON document on stdout, each check with a stable id
```

Checks: stale LaunchAgents · managed blocks out of date · retired vocabulary
in unmanaged instruction files · unmigrated engram rows · `~/.think/repo`
index stale vs HEAD · daemon running the installed version · configured LLM
provider reachable · hook + MCP registered and pointing at the installed
build · multiple `THINK_HOME`s present. Every repair `--fix` applies is a
function self-heal already calls; `think doctor --json` exists so setup
scripts can gate on it.

### Migration note

The rescue described above (under Upgrading) runs on **every** machine's
first `3.0.0` daemon start, including one that already pulled a shared
cortex branch from a teammate who upgraded earlier. If you share a cortex
with a team, expect a **one-time burst of backdated entries** to land on
that branch as each teammate's machine upgrades and runs its own migration —
this is expected, not corruption, and it is why every original timestamp is
preserved rather than stamped "now". Each migrated entry is tagged with the
`migrated-engram` topic, so `think recall --topic migrated-engram` lists
exactly what arrived (locally or from a peer) at a glance, and — since each
one is now an ordinary event or memory — it is reversible with `think
delete` like anything else.

### Fixed

- **`think update` no longer downgrades a machine that is ahead of `latest`.** It compared the installed version against the `latest` dist-tag by string equality and installed `@latest` on any difference, so a machine running a prerelease (`3.0.0-rc.1` while `latest` is still `2.6.1`) was downgraded — once per agent session, given the managed block runs `think update` at session start. The comparison is now real SemVer precedence: an install that is genuinely newer is kept with a one-line note naming both versions and the tag it tracks (`npm install -g @openthink/think@rc` to refresh), a prerelease behind its own release still upgrades (`3.0.0-rc.1` → `3.0.0`), and the daemon-drift sync plus managed-block refresh run on every one of those paths exactly as before. A registry answer that is not a version, and an unreachable registry on a prerelease machine, now install nothing and say why rather than resolving `@latest` from npm's cache.

- **A write made while the daemon is down now lands somewhere the daemon reads.** `think sync` and `think event` used to fall back to the v2 `engrams` table when the daemon was unreachable. Nothing drains that table and `think recall` does not read it, so those entries were stranded — silently, with the same `✓ … stored memory <id>` line a real write prints. They now go to the active cortex's `l1_outbox`, the durable hand-off every other L1 writer already uses, with `kind` preserved (the `engrams` table has no `kind` column, so an offline `think event` was also being demoted to a plain engram). The daemon indexes pending rows into L2 at startup, before it binds its socket, so the first `think recall` after `think daemon start` already sees them — no `think reindex` needed.

- **Entries already stranded in the `engrams` table are rescued, not abandoned.** The first daemon start after upgrading re-submits every unevaluated row — *including rows past their expiry* — through the normal write path: rows carrying decision text become events (content and decision on one line), the rest become memories, each keeping its **original timestamp** so recall ranks it where it belongs rather than as today's news. Rows written by `think subscribe poll` (`subscribe:*`) were local-only by design and are skipped. Each rescued entry is tagged with the `migrated-engram` topic, so if this lands as a burst on a shared cortex branch, `think recall --topic migrated-engram` identifies exactly what arrived and makes it reversible. Idempotent: each source row is stamped as it is migrated, so this happens once. A legacy row that cannot be made into a valid entry is reported and left in place — never dropped. Preview it with `think migrate-engrams --dry-run`, which prints per-cortex counts and writes nothing.

### Changed

- **Nothing prunes the legacy `engrams` table any more.** Pruning used to remove every expired row regardless of whether anything had evaluated it — and since the curator was retired years before the tier was, what it removed was unread decision logs (one reported run deleted 20). Its only caller, `think curate`, is now gone (see Removed) and the prune went with it, so an expired row simply waits for the rescue above.
- **New: `think migrate-engrams`.** Runs the rescue above on demand, for machines whose daemon has not restarted since the upgrade, or with `--dry-run` to see what it would move first. You normally never need it — daemon start does this by itself.
- **`think retro` no longer exits non-zero just because the daemon is down.** It writes the retro to L1 like `sync` and `event`, prints its normal `✓ … stored retro <id>` line, and exits 0. A shell caller doing `think retro … || handle_daemon_down` will stop seeing a failure there; a non-zero exit from `think retro` now means the write itself failed — an unwritable cortex, or content the quality gate rejects. That gate still runs on this path, and a daemon that *answers* and refuses is still fatal: only a daemon we cannot reach degrades.
- **`--silent` no longer suppresses one line.** On the daemon-unreachable path `think sync` and `think event` write a single note to stderr even under `--silent`, because a `--silent` auto-logging hook would otherwise have no trace that the daemon was down. stdout is byte-for-byte unchanged, so `OUT=$(think sync …)` callers are unaffected; a wrapper that treats any stderr output as a failure is the case to check.
- **Deleted commands now print a one-line removal pointer instead of commander's generic "unknown command" error.** `think curate` (incl. `--episode`, `--consolidate`), `think monitor`, `think curator` (`edit`/`show`), `think migrate-data`, `think log`, and `think cortex auto-curate`/`auto-sync` each exit non-zero with the same one-line-pointer treatment the removed *flags* already got (AGT-1297/1303) — registered hidden, so none show up in `--help` or the generated command table. `think curate`'s pointer explicitly names `think curate-retros` as a different, surviving command, since it's the confusable case. This closed the asymmetry the product reviewer flagged on the `3.0.0-rc.1` review, before `3.0.0` was promoted to `latest` (AGT-1325).

### Removed

- **The engram write tier is gone.** Every write command now produces a memory, an event or a retro, through the daemon — there is no other write tier. `insertEngram` and every call site are deleted, and nothing reads the `engrams` table except the one-shot rescue described above. Together with the `think sync` flag removals, this closes [#95](https://github.com/OpenThinkAi/think-cli/issues/95).

  **Commands removed** — `think <cmd>` now prints a one-line removal pointer and exits non-zero: `curate` (including `--episode` and the local two-pass split), `monitor`, `curator edit|show`, `migrate-data`, and `log`. `think log` wrote local entries rather than engrams, but it is the retired pre-cortex write command and `think sync` has been its replacement since v3. `think cortex auto-curate` and `think cortex auto-sync` are removed with their LaunchAgent installers; if you have either agent loaded, the daemon unloads and deletes it on its next start.

  **Flags removed** — `think recall --engrams` and `think subscribe poll --legacy-engrams` each exit non-zero with a one-line pointer rather than a generic "unknown option". Bare `think subscribe poll` is unchanged: it still prints its `think pull <team-cortex>` pointer.

  **Episodes are removed.** The episode curation flow had no path to a memory that did not go through an engram. `episode_key` remains on entries — `think subscribe` still stamps it, and recall still reads it for proxy provenance.

  **What stayed.** `think curate-retros` and the daemon's retro curation loop never touched engrams and are untouched. `think migrate-engrams --dry-run` stays — it is the rescue, and it has to outlive the tier it drains. The `engrams` table and its schema migrations stay in place, read-only, for one major; dropping them is a later change and **no schema migration is added here**.

  **`think list`, `think summary` and `think dashboard`** read the cortex entry store instead of the engrams table. On a cortex whose entries were written through the daemon these were previously showing an empty or stale table; they now show what `think recall` shows. Two output shapes change with the source: `think list` and `think summary --raw` label each row with its actual kind (`[memory]`, `[event]`, `[retro]`) where every row used to be labelled `[event]`, and the trailing count says "entries" rather than "events". A script grepping `think list` output for `[event]` will now match only genuine events.

  **`think cortex sync --if-online` logs under `[cortex sync]`**, not `[auto-sync]` — the LaunchAgent that prefix named is gone. The flag itself stays; it is still what you want from any external scheduler.

- **Nine `cortex.*` config keys are no longer read.** `curateEveryN`, `engramTTLDays`, `curatorPromptCharCap`, `selectivity`, `granularity`, `maxMemoriesPerRun`, `confirmBeforeCommit`, `idleWindowMinutes` and `staleWindowMinutes` were all read only by `think curate` or its prompt assembler. Setting one is not an error and nothing is rewritten in your config file: think prints one line on stderr naming the dead keys, once per invocation, and carries on.

## [3.0.0-rc.1] — 2026-09-17

Published under the `rc` npm dist-tag — `latest` stays on `2.6.1` until this
release is promoted (a separate, manual step). Install it explicitly:

```bash
npm install -g @openthink/think@rc
```

`think update` (which always installs `@latest`) will not touch a machine
running this release, and will not put it on a machine running 2.6.1 either —
that is the point of shipping a release candidate first. See
[Upgrading to 3.0](README.md#upgrading-to-30) for the full walkthrough. Once
`3.0.0` is promoted to `latest` (a separate, later step), a machine already
on the rc picks up the promotion on its next `think update` exactly like any
other release — no manual reinstall needed.

### Breaking

Every command and flag the v2 engram tier depended on is gone, but the two
are not removed the same way:

- **Removed flags**, on commands that still exist, exit non-zero with a
  one-line pointer to the replacement — `think sync -d`, `--context` and
  `-e` are the ones you're likeliest to have muscle memory for.
- **Removed commands** are gone outright: think's command parser reports
  them exactly as it would a typo — "unknown command" — with no pointer to
  a replacement, because there is no code path left to run once the
  registration is deleted. The one place this is worth calling out by name:
  `think curate` is removed, but `think curate-retros` is a *different*
  command that stays (retro curation never touched engrams). Typing
  `think curate` post-upgrade will not mention `curate-retros` — the table
  below is the pointer. This is the accepted behaviour for the release
  candidate (AGT-1303 specified "unknown command" for deleted commands); a
  one-line removal pointer for each deleted command name is tracked as
  AGT-1325 and lands before `3.0.0` is promoted to `latest`, so the rc is
  the only build where the asymmetry is visible.

| Removed | Use instead |
| --- | --- |
| `think sync -d` / `--decision` | `think event "Decided …"` |
| `think sync --context` | `think event` |
| `think sync -e` / `--episode` | `think event` |
| `think log` | `think sync` |
| `think curate` (incl. `--episode`, `--consolidate`) | nothing — the tier it curated is gone. `think curate-retros` is a different command and stays. |
| `think monitor` | `think recall` / `think memory` |
| `think curator edit` / `show` | nothing — there is no curator prompt to guide. |
| `think migrate-data` | `think doctor` reports anything still to migrate; `--fix` migrates it. |
| `think cortex auto-curate` / `auto-sync` | nothing — the daemon syncs on its own. |
| `think recall --engrams` | `think recall` (it searches everything) |
| `think subscribe poll --legacy-engrams` | `think pull <team-cortex>` |
| `think init --block-version` | `think init` — there is one template now. Whatever version an existing `CLAUDE.md`/`AGENTS.md` block was written with, self-heal rewrites it to the single template on the next `think update` (see below) — no manual migration. |

Nine `cortex.*` config keys that only the removed write tier read
(`curateEveryN`, `engramTTLDays`, `curatorPromptCharCap`, `selectivity`,
`granularity`, `maxMemoriesPerRun`, `confirmBeforeCommit`, `idleWindowMinutes`,
`staleWindowMinutes`) are now inert — setting one is not an error, and think
prints one advisory line naming the ones it finds rather than rewriting your
config file.

Full detail on every removal, and what each command's replacement looks like
day to day, is in the [Removed](#removed) section below and in the README's
[Upgrading to 3.0](README.md#upgrading-to-30) table — the two agree.

### Self-heal and `think doctor`

No prompt, no flag. On the first `3.0.0` daemon start (and via
`think doctor --fix`), think:

- **Reaps the retired LaunchAgents** — unloads and deletes every
  `ai.openthink.curate.*` and `ai.openthink.sync.*` job, matched by label
  across every `THINK_HOME` on the machine, not just the current one.
- **Migrates stranded rows** — see "Entries already stranded…" under Fixed
  below.
- **Refreshes managed blocks** — `think update` rewrites every `CLAUDE.md` /
  `AGENTS.md` block think has a record of, so agents stop being taught
  commands that no longer exist.

The next interactive `think` command prints a one-time summary of what was
healed. `think doctor` reports (and `--fix` repairs) anything self-heal could
not do unattended — stale LaunchAgents, out-of-date managed blocks, rows still
waiting to be migrated, a stale `~/.think/repo` index, a daemon running a
different build than the one installed, unreachable LLM providers, a missing
Claude Code hook/MCP registration, more than one `THINK_HOME` present, a
cortex branch carrying a bad salvage commit, and retired vocabulary in
instruction files think does not manage. `think doctor --json` exists so setup
scripts can gate on it.

### Fixed

- **`think update` no longer downgrades a machine that is ahead of `latest`.** It compared the installed version against the `latest` dist-tag by string equality and installed `@latest` on any difference, so a machine running a prerelease (`3.0.0-rc.1` while `latest` is still `2.6.1`) was downgraded — once per agent session, given the managed block runs `think update` at session start. The comparison is now real SemVer precedence: an install that is genuinely newer is kept with a one-line note naming both versions and the tag it tracks (`npm install -g @openthink/think@rc` to refresh), a prerelease behind its own release still upgrades (`3.0.0-rc.1` → `3.0.0`), and the daemon-drift sync plus managed-block refresh run on every one of those paths exactly as before. A registry answer that is not a version, and an unreachable registry on a prerelease machine, now install nothing and say why rather than resolving `@latest` from npm's cache.

- **A write made while the daemon is down now lands somewhere the daemon reads.** `think sync` and `think event` used to fall back to the v2 `engrams` table when the daemon was unreachable. Nothing drains that table and `think recall` does not read it, so those entries were stranded — silently, with the same `✓ … stored memory <id>` line a real write prints. They now go to the active cortex's `l1_outbox`, the durable hand-off every other L1 writer already uses, with `kind` preserved (the `engrams` table has no `kind` column, so an offline `think event` was also being demoted to a plain engram). The daemon indexes pending rows into L2 at startup, before it binds its socket, so the first `think recall` after `think daemon start` already sees them — no `think reindex` needed.

- **Entries already stranded in the `engrams` table are rescued, not abandoned.** The first daemon start after upgrading re-submits every unevaluated row — *including rows past their expiry* — through the normal write path: rows carrying decision text become events (content and decision on one line), the rest become memories, each keeping its **original timestamp** so recall ranks it where it belongs rather than as today's news. Rows written by `think subscribe poll` (`subscribe:*`) were local-only by design and are skipped. Each rescued entry is tagged with the `migrated-engram` topic, so if this lands as a burst on a shared cortex branch, `think recall --topic migrated-engram` identifies exactly what arrived and makes it reversible. Idempotent: each source row is stamped as it is migrated, so this happens once. A legacy row that cannot be made into a valid entry is reported and left in place — never dropped. Preview it with `think migrate-engrams --dry-run`, which prints per-cortex counts and writes nothing.

### Changed

- **Nothing prunes the legacy `engrams` table any more.** Pruning used to remove every expired row regardless of whether anything had evaluated it — and since the curator was retired years before the tier was, what it removed was unread decision logs (one reported run deleted 20). Its only caller, `think curate`, is now gone (see Removed) and the prune went with it, so an expired row simply waits for the rescue above.
- **New: `think migrate-engrams`.** Runs the rescue above on demand, for machines whose daemon has not restarted since the upgrade, or with `--dry-run` to see what it would move first. You normally never need it — daemon start does this by itself.
- **`think retro` no longer exits non-zero just because the daemon is down.** It writes the retro to L1 like `sync` and `event`, prints its normal `✓ … stored retro <id>` line, and exits 0. A shell caller doing `think retro … || handle_daemon_down` will stop seeing a failure there; a non-zero exit from `think retro` now means the write itself failed — an unwritable cortex, or content the quality gate rejects. That gate still runs on this path, and a daemon that *answers* and refuses is still fatal: only a daemon we cannot reach degrades.
- **`--silent` no longer suppresses one line.** On the daemon-unreachable path `think sync` and `think event` write a single note to stderr even under `--silent`, because a `--silent` auto-logging hook would otherwise have no trace that the daemon was down. stdout is byte-for-byte unchanged, so `OUT=$(think sync …)` callers are unaffected; a wrapper that treats any stderr output as a failure is the case to check.

### Removed

- **The engram write tier is gone.** Every write command now produces a memory, an event or a retro, through the daemon — there is no other write tier. `insertEngram` and every call site are deleted, and nothing reads the `engrams` table except the one-shot rescue described above. Together with the `think sync` flag removals, this closes [#95](https://github.com/OpenThinkAi/think-cli/issues/95).

  **Commands removed** — `think <cmd>` now reports an unknown command: `curate` (including `--episode` and the local two-pass split), `monitor`, `curator edit|show`, `migrate-data`, and `log`. `think log` wrote local entries rather than engrams, but it is the retired pre-cortex write command and `think sync` has been its replacement since v3. `think cortex auto-curate` and `think cortex auto-sync` are removed with their LaunchAgent installers; if you have either agent loaded, the daemon unloads and deletes it on its next start.

  **Flags removed** — `think recall --engrams` and `think subscribe poll --legacy-engrams` each exit non-zero with a one-line pointer rather than a generic "unknown option". Bare `think subscribe poll` is unchanged: it still prints its `think pull <team-cortex>` pointer.

  **Episodes are removed.** The episode curation flow had no path to a memory that did not go through an engram. `episode_key` remains on entries — `think subscribe` still stamps it, and recall still reads it for proxy provenance.

  **What stayed.** `think curate-retros` and the daemon's retro curation loop never touched engrams and are untouched. `think migrate-engrams --dry-run` stays — it is the rescue, and it has to outlive the tier it drains. The `engrams` table and its schema migrations stay in place, read-only, for one major; dropping them is a later change and **no schema migration is added here**.

  **`think list`, `think summary` and `think dashboard`** read the cortex entry store instead of the engrams table. On a cortex whose entries were written through the daemon these were previously showing an empty or stale table; they now show what `think recall` shows. Two output shapes change with the source: `think list` and `think summary --raw` label each row with its actual kind (`[memory]`, `[event]`, `[retro]`) where every row used to be labelled `[event]`, and the trailing count says "entries" rather than "events". A script grepping `think list` output for `[event]` will now match only genuine events.

  **`think cortex sync --if-online` logs under `[cortex sync]`**, not `[auto-sync]` — the LaunchAgent that prefix named is gone. The flag itself stays; it is still what you want from any external scheduler.

- **Nine `cortex.*` config keys are no longer read.** `curateEveryN`, `engramTTLDays`, `curatorPromptCharCap`, `selectivity`, `granularity`, `maxMemoriesPerRun`, `confirmBeforeCommit`, `idleWindowMinutes` and `staleWindowMinutes` were all read only by `think curate` or its prompt assembler. Setting one is not an error and nothing is rewritten in your config file: think prints one line on stderr naming the dead keys, once per invocation, and carries on.

## [2.6.1] — 2026-08-25

Fixes the request deadline shipped in 2.6.0, which could not exceed ~300 seconds no matter what it was set to.

### Fixed

- **`timeoutMs` above ~300s had no effect, and the resulting failure blamed the wrong thing.** Node's built-in `fetch` applies its own `headersTimeout` (300s), and an `AbortSignal` cannot raise it — a signal bounds a request from above, it does not extend one. So the deadline added in 2.6.0 could only ever make requests fail *sooner* than 300s, never later. Worse, the abort arrives as `UND_ERR_HEADERS_TIMEOUT`, a transport error, so it was reported as `LlmUnavailableError`: *"can't reach your LLM server — is it running?"* about a server that was healthy and mid-generation. Measured on a 27B local model: a 31,444-token prefill plus generation, killed at 304s with `timeoutMs` set to 40 minutes.

  The client now issues requests through undici's own `fetch` with a dispatcher that disables both ceilings (`headersTimeout: 0`, `bodyTimeout: 0`), leaving the configured `timeoutMs` as the only deadline. `undici` is a new runtime dependency: Node's global `fetch` rejects a dispatcher from the standalone package with `UND_ERR_INVALID_ARG`, so the two are not interchangeable and importing undici's `fetch` is required rather than stylistic.

  As a backstop, `UND_ERR_HEADERS_TIMEOUT` and `UND_ERR_BODY_TIMEOUT` are now classified as `LlmTimeoutError` regardless of which fetch implementation produced them, so a timeout always names the setting to raise instead of sending you to debug a working process.

  **Scope.** Requests completing inside ~300s were never affected, which is essentially all Anthropic traffic and any modestly-sized local prompt. This was also not a regression: the 300s ceiling predates 2.6.0 and behaved identically in 2.5.2 — what 2.6.0 added was a knob that advertised control it did not have. Failure remained safe throughout (work left pending, nothing corrupted, nothing sent anywhere it should not go).

### Note

- **`undici` is a new runtime dependency, pinned to `^7`.** undici 8.x requires Node ≥22.19.0, which is above this package's declared floor of ≥22.5.0; 7.x requires ≥20.18.1 and is comfortably inside it. Raising the supported Node floor in a patch release would be the wrong trade, so 7.x it is. The dispatcher behaviour was verified on 7.29.0, not assumed from the 8.x check.
- **Choosing a provider for the strict-schema operations.** `compaction` and `supersession` need a server that honours `response_format: json_schema`. Not every OpenAI-compatible server does — `mlx_lm.server` accepts the field and ignores it, so the response shape rests on the prompt alone. The README's provider section carries a one-line curl to test whichever server you plan to use.

## [2.6.0] — 2026-08-25

think's LLM work becomes provider-agnostic: every operation can be pointed at Anthropic, an on-device model, or any OpenAI-compatible API, individually. Includes a fix for a consent gate that a non-Anthropic endpoint could bypass entirely.

**Opt-in.** With no `cortex.llm` block, every operation runs on Anthropic exactly as it did in 2.5.2, and an existing `cortex.local` block keeps the scope it always had (curation). Nothing moves to a different model unless you name it.

### Security

- **The LLM consent gate now keys on data egress rather than on provider identity.** `requireLlmConsent` was enforced inside the Anthropic client, so it protected the Anthropic path and nothing else. The OpenAI-compatible client — named `LocalLlmClient` on the assumption it only ever addressed on-device servers — carried no gate at all. Pointing `THINK_LOCAL_ENDPOINT` (or `cortex.local.endpoint`) at a public API therefore shipped the full curation envelope to a third party with no consent check, while the identical send to Anthropic was refused. Egress is now a declared property of each provider (`offMachine`), evaluated in the router before any request is built, and covers both the new `cortex.llm` config and the legacy `cortex.local` block. When `offMachine` is omitted it is inferred from the endpoint: loopback (`localhost`, `127.0.0.1`, `::1`) is on-machine, everything else is off-machine, and an unparseable endpoint fails closed. Loopback configurations are unaffected and still need no consent.

### Added

- **`cortex.llm` — a provider registry with per-operation routing.** Declare any number of named providers (`kind: "openai"` for anything speaking `/chat/completions`, or `kind: "anthropic"`), pick a `default`, and assign individual operations via `operations`. Assignable: `curation`, `event-detection`, `episode`, `terminal-event`, `retro-dedupe`, `summary`, `dashboard`, `long-term`, `compaction`, `supersession`. Note that `dashboard` covers the status digest — the panel summaries `think dashboard` renders — and not the dashboard's interactive `ask`, which is a separate, non-assignable operation (see "Not changed"). `fallback` names where to go when a task exceeds a provider's `ctxBudget`; a fallback that leaves the machine still requires consent, and if the fallback cannot take the task either the work is skipped and left pending rather than retried elsewhere. `apiKeyEnv` reads the key from an environment variable rather than storing it in a config file that syncs. `offMachine` declares whether a provider puts content on the network and therefore whether consent is required; it is inferred from the endpoint when omitted, and setting it to `false` suppresses the consent requirement for a non-loopback host you trust (a box on your own LAN, or a hostname alias that resolves to loopback — inference is by hostname, so `my-laptop.local` is treated as off-machine until you say otherwise). Unknown keys in `operations` now warn instead of being silently ignored.
- **Per-provider `timeoutMs` (default 900,000).** The OpenAI-compatible client previously passed no deadline, so Node/undici aborted at its own 300s default and the abort surfaced as `LlmUnavailableError` — "is it running?" about a server that was running fine and still generating. A 27B model doing a 30k-token prefill plus generation exceeds 300s routinely. Timeouts are now a distinct `LlmTimeoutError` whose message names the setting to raise.
- **`disableThinking`** sends `chat_template_kwargs: { enable_thinking: false }`, so reasoning models don't spend a structured-output budget on a preamble the caller discards. Servers that don't implement it ignore the field silently — think cannot tell whether it took effect, so verify against your server if it matters. The same is true of `response_format: json_schema`, which `mlx_lm.server` accepts and ignores; the README carries a one-line curl to check yours before routing the strict-schema operations (`compaction`, `supersession`) to it.

### Changed

- **Every LLM operation routes through the provider abstraction.** Previously only `think curate` consulted it; `summary`, `dashboard`, `long-term`, `curate-retros`, episode and terminal-event curation, and the daemon's compaction and supersession workers each built their own Anthropic call. Anthropic is now one provider among others rather than the floor beneath them. With no `cortex.llm` block, behaviour is unchanged.
- **An existing `cortex.local` / `llmProvider` config keeps its original scope: curation only.** When those settings were written, curation was the only operation that consulted the router, so that is the whole of what they opted into — and an upgrade does not extend them to cover nine operations they never named. `summary`, `dashboard`, `long-term`, `episode`, `terminal-event`, `retro-dedupe`, `compaction` and `supersession` continue to run on Anthropic for a legacy config. Routing them requires `cortex.llm`, which is new surface and therefore a deliberate choice.
- **Prompt-size estimation is now deliberately conservative (~3.5 chars/token, was 4.0).** Measured against a real curation envelope: 109,252 chars tokenized to 31,780 tokens, which the old divisor predicted as 27,313 — 14% low, enough to wave a prompt 3,780 tokens over a 28,000 budget straight through. Tasks that previously cleared a hand-tuned `ctxBudget` may now route to `fallback` or be left pending; raise `ctxBudget` to match the model's real context window.
- **The daemon's compaction and supersession workers keep their guarantees while routed.** `strictSchema` demands server-side shape enforcement (forced `tool_use` on Anthropic, `response_format: json_schema` elsewhere) and stays opt-in so the curation prompts, tuned to emit JSON unaided, keep their advisory behaviour. `cacheSystem` preserves their ephemeral prompt cache. `LlmResponse.truncated` generalises `stop_reason: max_tokens` / `finish_reason: length`, keeping supersession's truncation check — which fails rather than retrying, since an identical call truncates identically. `LlmStructuredOutputError` separates a shape failure worth one retry from a transport error that must propagate.
- **`LocalLlmClient` is renamed `OpenAiCompatibleLlmClient`**, which is what it always was: a configurable base URL and bearer token. `lib/llm/local.ts` remains as a deprecated re-export.

### Not changed

- **The dashboard's `ask` stays on the Claude Agent SDK** and is not assignable via `cortex.llm.operations` — distinct from the `dashboard` key above, which routes the status digest. There is no operation name for `ask`; setting one has no effect. It is agentic rather than one-shot — a multi-turn loop calling MCP tools — and the one-shot client contract cannot express it without either dropping its tools or carrying MCP servers, turn caps and tool allowlists no other caller needs.

## [2.5.2] — 2026-07-24

Closes #91: `think update` replaced the CLI but left the resident daemon serving the previous version's code indefinitely, with no signal that anything was wrong — recall, sync, and compaction all run daemon-side, so an update could silently not take effect.

### Changed

- **`think update` now restarts the resident daemon when it is serving older code.** After a successful update — and also when the package is already current but the daemon drifted (e.g. a previous update, or a direct `npm install -g`) — the daemon is stopped and started again so it serves the freshly installed version. The restart shells out to the newly installed entry point rather than reusing the running process's in-memory modules, so the new daemon is guaranteed to be new code. If the restart fails, `update` prints the manual recovery commands (`think daemon stop && think daemon start`) instead of failing the update. No daemon running → no restart (the next `think daemon start` picks up the new code anyway).

### Added

- **`think daemon status` surfaces daemon/CLI version drift.** When the daemon's reported version differs from the CLI's, `status` emits a `cli_version=<version>` line — its presence is the script-facing drift flag, keeping the key=value stdout contract intact — plus a human-readable stderr warning with the restart commands. This catches drift no matter how the package was updated.

## [2.5.1] — 2026-07-24

### Security

- **Dependency pass resolving 33 of the 37 open GitHub security alerts.** Semver-compatible fixes via `npm audit fix` (hono 4.12.27 — CORS wildcard-credential reflection among seven advisories — plus fast-uri, protobufjs, postcss, vite, body-parser, qs, ip-address, launch-editor), and two evaluated bumps: `@anthropic-ai/sdk` ^0.81 → ^0.115 and `@hono/node-server` ^1.13 → ^2.0.11 (serve() surface unchanged; serve tests pass on 2.x). Root `overrides` force patched `esbuild` ^0.28.1 under tsup and `@hono/node-server` ^2 under `@modelcontextprotocol/sdk`, whose own pins remain on vulnerable ranges.
- **Known-open (no upstream patch):** `adm-zip` <0.6 and `sharp` <0.35, transitive via `@huggingface/transformers` → `onnxruntime-node`. think uses only the text-embedding pipeline — neither package's vulnerable code paths are reachable — and both resolve automatically when transformers bumps them.
- **Policy note:** the GitHub repo is a read-only mirror of the stamp-gated origin — dependabot PRs there are treated as advisory signal and are never merged on GitHub. Dependency fixes land through the stamp flow (like this release), after which dependabot closes its PRs and alerts automatically.

## [2.5.0] — 2026-07-24

Closes #87: LLM curation could supersede an entry with an unrelated one, silently hiding it from active recall with no way to discover or undo the link.

### Added

- **Structural evidence gate on supersession.** Curation retrieves supersession candidates by embedding similarity — shared vocabulary — but hiding a record demands evidence of a shared *subject*. An LLM-proposed supersession is now accepted only when the two entries share a topic tag or a named entity (repo slug, ticket id, `#N` ref, filename, hyphenated identifier). When both entries carry structure and none of it overlaps, the link is rejected and logged to the daemon log (`<think home>/daemon.log`, lines beginning `supersession evidence gate:` / `[supersession] evidence gate:`) so a blocked link is auditable; plain structure-free prose (a "use pnpm" retro superseding "use npm") still defers to the LLM as before. A pairwise cosine floor (`compaction.supersedeMinCosine`, default 0.4, applied to both compaction and retro supersession) backstops the gate. The gate's test fixtures are the real mislinked and correctly-consolidated pairs from the issue report.
- **`think supersession` — subcommands `list`, `show <id>`, `revert <id>`.** Superseded entries were previously discoverable only by querying SQLite directly. `list` enumerates hidden entries (most recent first, with totals), `show` explains an entry's supersession state in both directions (what hid it, what it hid), and `revert` restores an entry to active recall. Supersession state is per-peer local index state, so a revert is complete on that machine. (Noun-anchored group, same management-surface pattern as `think cortex`, `think daemon`, `think mcp`.)
- **Recall marks superseded entries.** Entries returned via `--include-superseded`/`--full` now carry `superseded_by`/`superseded_at` in JSON output and a `superseded_by="<id>"` attribute on the `<recall-result>` envelope, so a hidden record is distinguishable from an absent one. The fields are optional on the `RecallEntry` type (always set by this package's producers), so consumers that construct `RecallEntry` values are unaffected — the addition is non-breaking.

## [2.4.1] — 2026-07-24

### Fixed

- **Filtered recall no longer loses matches to the relevance floor (#83, reopened).** 2.4.0 moved `--kind`/`--topic`/`--since` filtering ahead of ranking, but the config-default relevance floor (0.6 cosine) still applied afterward — so `recall --topic X` returned only the matching entries that happened to embed near the query wording. A metadata filter asserts set membership; the query only orders the matching set. Constrained recall now skips the config-default floor, so `--topic T --limit N` returns `min(N, live matching entries)` regardless of how the query is phrased. An explicit per-call `relevance_floor` is still honored, and unconstrained recall keeps the floor as before.

## [2.4.0] — 2026-07-24

Four fixes from the field, reported as issues #83–#86 (thanks @shallow-alchemy). Together they restore the `think brief` repo-lessons section, which was empty on any long-lived cortex.

### Breaking

Two deliberate behavior changes to `think delete`, both part of the #84 fix — audit any script that shells out to it:

- **A zero-delete now exits 1** (previously 0, with `--match` even printing a success checkmark for deleting nothing). If a script treats any non-zero exit from `think delete` as fatal, it will now surface no-op deletions — which is the point, but plan for it.
- **`--match` patterns hitting more than 20 live entries are refused without `--force`.** Broad retractions against a shared cortex must now be explicit. Previously the same pattern would have (attempted to) delete everything it touched with no guard.

`--kind`/`--topic`/`--since` recall results also change shape in practice: filtered recalls that silently returned a fraction of matching entries (or none) now return the true top-N among matches. Consumers that had compensated with `--no-embed` workarounds can drop them.

### Added

- **`think delete` can finally retract entries from a shared cortex (#84).** The command now routes through a new daemon `delete` RPC that tombstones the entry in the active cortex index — the same store `recall` reads — and appends a tombstone line to the cortex branch, so the deletion reaches every peer and survives `think reindex`. Previously `delete` targeted an `entries` table in the legacy local `think.db` (a table that does not exist in cortex index DBs), so deleting any synced entry silently did nothing. Details:
  - Peers apply incoming tombstones to already-ingested rows — the pull loop's id-dedup fast path previously skipped tombstone lines entirely, so even supersession tombstones never propagated to members who had already pulled the entry.
  - A zero-delete is reported honestly: no green checkmark, exit code 1. `--match` previously printed `✓ Deleted 0 entry(ies)` for a total no-op.
  - `--match` hits above 20 entries require `--force`, guarding a shared cortex against one broad pattern.
  - The daemon must be running for cortex deletes (the tombstone is queued through it); installs with no cortex configured keep the old local-db behavior.

### Fixed

- **Recall filters no longer silently empty the result set (#83).** `--kind`/`--topic`/`--since` were applied *after* semantic retrieval, so entries matching the filter but ranking outside the embedding top-N were dropped — a filtered recall could return zero results while dozens of matching entries existed. Filters now constrain the candidate set *before* ranking: constrained recall pre-computes the matching id set and ranks exhaustively inside it, so the top-N is the top-N among matching entries. Unconstrained recall keeps the engine-backed KNN path unchanged.
- **`think brief` repo lessons work again (#83).** Brief's repo-lessons recall is an enumeration (kind + topic identify the set; the query only orders it), so it now disables the relevance floor for that call via a new per-call `relevance_floor` RPC override — a query orthogonal to your retros' text can no longer floor-drop the whole section and mislabel the repo as having no retros.
- **`think mcp install` registers where Claude Code actually reads (#85).** With `CLAUDE_CONFIG_DIR` set, Claude Code reads `$CLAUDE_CONFIG_DIR/.claude.json` — but the installer always wrote `~/.claude.json`, reporting success while the `think_recall`/`think_sync`/`think_expand` tools never appeared in any session. `install`/`uninstall` now resolve the env var (including config dirs outside `$HOME`) and print the path they wrote to.
- **Curation no longer eats your topics (#86).** The supersession worker's post-write enrichment replaced an entry's `topics_json` wholesale with LLM-derived topics, dropping user-supplied `--topic` values and — worse — the structural `repo:<context>` tag that scopes a retro to its repo. Derived topics are now *merged* after existing ones (case-insensitive dedup, capped at the ingestion limit), and compaction carries structural `repo:*` tags from the raw entry onto the compacted one.

## [2.3.1] — 2026-06-18

### Changed

- **`think init` no longer references retired `oteam` / role-pipeline tooling.** The onboarding block it writes into `CLAUDE.md`/`AGENTS.md` previously (a) told every agent, in the retro-reading section, that the `/assign-ticket` and `/implement-project` orchestrator skills "handle this deterministically" — unconditionally, in every init — and (b) appended an `oteam`-workspace cadence line when an `~/.open-team` config was detected. Both pointed at tooling that has been retired. The unconditional `/assign-ticket`·`/implement-project` line is removed, and the entire `oteam`-workspace detection feature (`detectOteamWorkspace`, the conditional segment, the `--minimal`/help text, and the related console notices) is dropped along with its tests. Existing managed blocks refresh on the next `think init` run.

## [2.3.0] — 2026-06-17

### Added

- **Automatic embedding pruning reclaims cortex L2 disk and per-query RAM.** A long-lived cortex accumulates embedding BLOBs (384-dim float32 ≈ 1.5 KB each) on tombstoned and superseded rows that recall no longer uses — dead weight that also inflates the brute-force search backend, which loads every embedding into memory on each recall. A new daemon-scheduled prune loop clears these stale embeddings and VACUUMs to return the freed pages to the OS. Specifics:
  - **Zero-touch:** the loop starts on daemon boot, so updating `think` is all you do — there is no manual command. The first pass fires shortly after boot.
  - **What it prunes:** tombstoned rows (Tier 0) and rows superseded past a grace window (Tier 1) — never a row recall still uses.
  - **Lossless and reversible:** embeddings are a local index, not part of the L1 JSONL source of truth, so pruning preserves content, keyword recall, and `sync_version`. `think reindex` re-embeds any cleared row.
  - **Configurable:** `cortex.pruneIntervalHours` sets the cadence (default 24; `0` disables the loop). `cortex.pruneSupersededGraceDays` sets the Tier 1 grace window (default 14; `0` prunes superseded rows immediately).
  - **Bonus reclaim:** the gated VACUUM also returns pre-existing free-list bloat from compaction/reindex churn to the OS, not just space freed by this pass.

## [2.2.0] — 2026-06-10

Stable release. Includes everything from 2.2.0-alpha.0 — `think dashboard` and its `config.dashboard` customization surface now ship on the `latest` dist-tag (see the alpha entry below for the full description) — plus the following changes landed since the alpha.

### Added

- **Recall provenance tags and source filters.** Every recall entry is tagged with its provenance (`self`/`peer`/`proxy`/`unknown`), and new `--source`/`--exclude-source` flags filter by it (AGT-465).
- **Per-source trust tiers with quarantine.** Untrusted-source content is quarantined out of recall output instead of blending in with trusted memories (AGT-466).
- **Dashboard ask receives view context.** The prompt box forwards view-supplied context (selected item, active filter) into the agentic ask, wrapped in `<data>` tags with a treat-as-data guard in the system prompt.

### Changed

- **Recall output is now wrapped in `<recall-result>` delimiters** so agent consumers can reliably extract the result block from surrounding terminal noise (AGT-464). Programmatic callers will now receive `<recall-result>…</recall-result>` wrapper lines on stdout; agent consumers should strip or pattern-match on them.
- **Breaking (migration v19): the long-term summary tier is removed; long-term events are now the sole long-term tier** across recall, curate, and the backfill curator (AGT-479, #68). The migration drops the `longterm_summary` table — if you had a summary row, that data is deleted on upgrade. A one-time notice on migration points you at `think long-term backfill` to regenerate the equivalent long-term events.

### Fixed

- **`think mcp install` configs actually start the server now (#75).** The installer registers `node dist/mcp/server.js`, but the module never invoked `runMcpServer()` when launched directly — every installed config loaded the module, exited 0, and surfaced in Claude Code as "MCP error -32000: Connection closed". A direct-invocation guard self-starts the server; configs already in the field start working on upgrade with no rewrite. Thanks @kennytwitchell.
- **Daemon git polling no longer flashes console windows on Windows.** The async git runners used by the pull loop and push debouncer now pass `windowsHide`, matching the sync runners.
- **Push debouncer self-heals a non-fast-forward stale clone (AGT-478, #72).** On a non-FF rejection the retry hard-resets the local branch to the fetched origin tip instead of looping on the same stale parent forever; a large-behind short-circuit (`cortex.largeBehindThreshold`, default 10) takes the reset path immediately, and permanent NFF failures now surface via `/v1/health`.
- **Recall recency ordering restored for negative-cosine entries (AGT-477).** A sign-aware effective weight makes older negative-similarity entries decay toward lower rank instead of toward zero, so newer entries rank above older ones across the full similarity range.

## [2.2.0-alpha.0] — 2026-06-06

### Added

- **`think dashboard` — a browser status dashboard with an AI prompt box (alpha).** Renders configurable panels over your recent work-log window — by default *Working on* / *Shipped today* / *Unfinished* — plus a center prompt box that answers free-form questions agentically by driving think's own `think_recall`/`think_expand` MCP tools over your corpus. Like `think retro-usage`, it opens via the external `ui-leaf` binary (`npm i -g @openthink/ui-leaf`); `--json` dumps the data headless. The panels and prompt box call the Claude API and are consent-gated (`THINK_LLM_CONSENT`), exactly like `think summary`.
- **Heavy org customization via `config.dashboard`.** Every axis is config, not a fork: `view` (or `--view`) swaps the `.tsx` presentation; `panels[]` declares your own panels and AI buckets (`render: "digest"` for an AI bucket whose `desc` drives the prompt, or `"today"` for a raw, live-tailed list); `windowDays` sets the history window; `digest.{model,prompt}` overrides the digest AI; and `ask.servers` registers extra MCP servers (e.g. a Linear server) so the prompt box can cross-check other systems. Omitting the block reproduces the built-in three-panel default.

> **Alpha release.** Published under the `alpha` dist-tag — `latest` is unaffected. Install with `npm i -g @openthink/think@2.2.0-alpha.0`. Requires the `ui-leaf` binary on PATH to open the view.

## [2.1.1] — 2026-06-07

### Fixed

- **`think cortex pull|push|sync --cortex <name>` no longer bails with "No active cortex" (#63).** The program-level `-C/--cortex` global option was shadowing the subcommand `--cortex` flag (commander v13 long-flag resolution lands the value on the program option), so `opts.cortex` was undefined inside the subcommand handler and the early-bail fired even though a cortex name was passed. The three subcommand handlers now resolve via `this.optsWithGlobals()` with precedence `subcommand --cortex > global -C/--cortex > config.cortex.active`. Equals form (`--cortex=<name>`) and the global short form (`think -C <name> cortex pull`) also resolve correctly. The no-flag default (use the active cortex) is unchanged.

## [2.1.0] — 2026-06-04

### Added

- **Slack huddle/meeting transcripts are now ingested into memory (#74).** On a `:hive:`-reacted thread, the Slack connector picks up the verbatim `.vtt` transcript Slack auto-posts after a huddle (when transcription is enabled), normalizes it into `Speaker: text` dialogue turns, and emits a new terminal `huddle.transcript` event that the curator segments into per-topic memories — the same path meeting transcripts already use. When no verbatim transcript exists, it falls back to the AI-notes summary canvas. The bot only reads files shared into channels it belongs to; files it can't access are skipped silently.
- Very long transcripts are capped at 500k characters; when that happens the stored `huddle.transcript` event carries `truncated: true` so the curator (and you) can tell the tail was dropped.

### Setup / Migration

- **Add the `files:read` scope to your Slack bot and re-authorize it.** Transcript download requires it; without it, huddle-transcript ingestion is silently skipped (ordinary thread-text ingestion is unaffected). If your bot was already provisioned with `files:read`, no action is needed.

## [2.0.0] — 2026-06-02

### Changed (breaking)

- **Retros now live on your home cortex, tagged by repo context — not on per-repo cortex branches (iterative-learning v3; reverses the v2 #70 "Option B" locality decision).** A retro is no longer routed to a separate `cortex/<repo>` branch that the daemon had to `git switch` to. It is stored on your **home cortex** (the active one, or `-C <name>`) and tagged with a reserved `repo:<context>` topic, where the context is the basename of the git repo you run the command in (auto-detected). Recall and `think brief` scope to that context. Different teams/home cortices can now hold different lessons for the same repo — this is intentional. Eliminates the shared-worktree branch-switching that was the root of a recurring bug class (#65, #69).
  - **`think retro "<lesson>"`** is now zero-flag in the common case: it auto-detects the repo context. `--context <name>` overrides the detected context; outside a git repo the retro is stored untagged. **`--cortex`/`-C` now selects the home cortex to store on** (consistent with every other command) — it no longer names a per-retro bucket. Old `think retro "..." --cortex <repo>` invocations keep working but now store on a cortex literally named `<repo>`; switch them to `--context <repo>`.
  - **`think brief`** reads from the home cortex and scopes the retro section to the current repo context (auto-detected); `--context <name>` overrides. The separate per-repo cortex argument is gone.
  - **`think recall`** adds an additive working-context boost: retros tagged for the repo you're in surface first, without hard-filtering out cross-context lessons. Tunable via `config.recall.contextBoost` (default 0.1); `--no-context` disables it.
  - Scheduled curation now includes the home cortex (it previously excluded the active cortex, which is where retros now live). Curation remains retro-scoped, so memory/event entries are untouched.

### Added

- **`think retro-migrate` — fold legacy per-repo cortices into your home cortex.** `think retro-migrate --to <home> [--from <a,b,c>]` copies every retro from the source cortices onto the target home cortex, tagged `repo:<source>`, then tombstones the source copy. Both halves sync to all peers. **Dry-run by default** (preview counts); pass `--apply` to perform it. Idempotent — re-running, or running after another peer migrated, is a no-op. Forward-only (a synced tombstone cannot be cleanly un-synced), so preview before applying. Run this once per machine after upgrading.

### Migration

Existing retros stay on their old `cortex/<repo>` branches until you run `think retro-migrate --to <your-home-cortex> --apply`. Until then, `think brief` in a repo will show no retros for that context (they haven't moved yet). New retros written after upgrade already follow the v3 model.

## [1.11.1] — 2026-05-31

### Fixed

- **Dirty shared worktree no longer wedges branch switching for every cortex (#69).** The daemon time-shares one git worktree across all cortex branches (one orphan branch per cortex). A cycle that crashed or aborted after appending to an L1 page but before committing could leave that worktree dirty; from then on, every `git switch`/`git merge --ff-only` for **any** cortex aborted with "Your local changes to the following files would be overwritten by checkout", wedging read/write across all cortexes with no self-heal until a human cleaned the tree by hand. think now self-heals before switching/merging: it salvages the leftover with a commit on the current branch (every tracked path belongs to the checked-out cortex by the orphan-branch invariant, so the data is preserved — not discarded as `git reset --hard` would). Applied to both git seams (the synchronous CLI/compaction path and the async push-debouncer). Staging is tracked-only (`git add -u`), so stray untracked files are never swept into cortex history.
- **Daemon error messages are no longer truncated mid-sentence.** The `retro`, `log`, and `event` commands capped daemon-sourced errors at 200 characters, clipping git's remediation hint (e.g. "Please commit your changes or stash them…") exactly when the user needed it. The cap is now 1000 characters so the actionable part of the message survives.

## [1.11.0] — 2026-05-29

### Added

- **Local-first LLM curation (opt-in) — route `think curate` to a local model, fall back to Claude only on size.** think can now run curation on a local, OpenAI-compatible model server (oMLX/Qwen — the same kind of endpoint hal9k's local review targets) instead of Anthropic. A new `lib/llm/` adapter introduces a single `LlmClient` interface with two backends — `LocalLlmClient` (on-device, `/chat/completions`) and `AnthropicLlmClient` (the existing gated Claude Agent SDK path) — behind a `RouterLlmClient` that implements the policy: **default to local when configured, fall back to Anthropic only when a task overflows the local context budget _and_ LLM consent is granted.** Local calls never leave the machine, so they bypass the consent gate entirely; consent now gates only the cloud path. Configure via `cortex.llmProvider` (`auto` | `local` | `anthropic`, default `auto`) and `cortex.local.{endpoint, model, apiKey, ctxBudget}`, or the `THINK_LOCAL_ENDPOINT` / `THINK_LOCAL_MODEL` / `THINK_LOCAL_API_KEY` / `THINK_LLM_PROVIDER` env vars.
- **Two-pass local curation closes the event-detection gap.** Small local models do engram→memory triage well but drop long-term-event detection when both run in one prompt; given a focused prompt they match Claude on events. So when curation routes local, think splits it into two passes — tier A (engrams → memories + purges) then tier B (memories → long-term events) — both on the local model. Anthropic-only curation keeps the single combined pass (no behaviour change, no doubled call).

### Changed

- **Configured-but-unreachable local server now skips gracefully instead of failing.** If `cortex.local` is set but the server is down, `think curate` skips the run (engrams stay pending for the next run), prints `can't reach your local LLM server at <endpoint> — is it running?` plus how to switch to Claude, and exits cleanly — it does **not** hard-fail and does **not** silently reroute to the cloud (availability is treated differently from size overflow). Size-overflow fallback to Claude (with consent) is unchanged.

### Upgrade notes

- **No action required; inert by default.** With no local endpoint configured — i.e. every existing install and fresh install — curation behaves exactly as in 1.10.x (Claude via the Agent SDK). The local-first path activates only when you explicitly set `cortex.local.endpoint`.

## [1.9.4] — 2026-05-24

### Added

- **`THINK_ANTHROPIC_KEY` — think-namespaced Anthropic API key (AGT-436).** The proxy's raw Messages API curation backend (`THINK_CURATION_BACKEND=api`) previously required exporting `ANTHROPIC_API_KEY`. Because every Anthropic SDK tool in the same shell reads that variable, setting it to satisfy think's curation backend would silently re-route tools like Claude Code from their subscription billing path to per-token API billing — with no indication to the user. The fix: think now reads a namespaced key `THINK_ANTHROPIC_KEY` first and falls back to `ANTHROPIC_API_KEY` only as a deprecated legacy path (emitting a one-time warning to stderr). With `THINK_ANTHROPIC_KEY` set and `ANTHROPIC_API_KEY` absent, Claude Code and other tools in the same shell keep their subscription billing unaffected. All three raw-API sites are fixed (`curator.ts:890`, `daemon/supersession/call.ts`, `daemon/compaction/call.ts`) via a single shared `resolveThinkApiKey()` helper.

### Changed

- **`ANTHROPIC_API_KEY` is now a deprecated fallback for think's API calls.** Existing deployments continue to work without any changes (back-compat). A one-time warning is emitted to stderr (never stdout — the daemon/proxy paths may have stdout consumers) when `ANTHROPIC_API_KEY` is the only key available. Migrate to `THINK_ANTHROPIC_KEY` at your next convenient opportunity.

### Upgrade notes

- **New installs:** set `THINK_ANTHROPIC_KEY` (not `ANTHROPIC_API_KEY`) in your proxy environment. This is the only key think needs; it stays scoped to think and does not interfere with other Anthropic tools.
- **Existing installs:** no immediate action required. `ANTHROPIC_API_KEY` still works; you'll see a one-time deprecation warning in daemon logs. To suppress the warning and isolate billing, rename `ANTHROPIC_API_KEY` → `THINK_ANTHROPIC_KEY` in your deployment config and remove `ANTHROPIC_API_KEY` from the daemon's environment.
- **Daemon restart required** after changing env vars, as always (the daemon inherits env at spawn time).

## [1.9.3] — 2026-05-24

### Added

- **`think serve` scheduler telemetry — per-tick and per-curation timing.** The scheduler already measured each tick's poll vs curate phases (the `TickReport` timestamps) but never surfaced them, leaving the proxy a black box for performance. It now logs a structured line per tick — `[open-think serve] [tick] total_ms=… poll_ms=… curate_ms=… polled=… curated=… errored=… curate_backend=api|agent-sdk curate_skip=…` — and one per curated event — `[open-think serve] [curate] event=… backend=… ms=… status=… memories=…`. This makes where a tick's wall-clock actually goes (poll vs curation vs idle) and each curation's real latency + backend directly readable from `railway logs`, instead of inferred. Pure observability; no behavior change.

## [1.9.2] — 2026-05-24

### Added

- **`THINK_CURATION_BACKEND=api` — opt-in raw Messages API curation backend for `think serve` (proxy).** By default, terminal-event curation runs through the Claude Agent SDK (`query`), which on a user's machine authenticates via their Claude Code login/subscription — so local `think` usage stays covered by the subscription and is **not** billed per-token. That default is unchanged. The Agent SDK, however, spins up the full agent runtime per call (~12s of harness overhead for a zero-tool single-shot generation); measured against the raw Anthropic Messages API the same curation is ~4s. An operator can now set `THINK_CURATION_BACKEND=api` (which engages only when `THINK_ANTHROPIC_KEY` or `ANTHROPIC_API_KEY` is also present) to curate via the raw Messages API instead — ~4–5× faster, on the same pay-as-you-go billing the proxy already uses. Subscription users never set the flag and are completely unaffected; if the flag is set without a key it falls back to the Agent SDK. **Note:** prefer `THINK_ANTHROPIC_KEY` over `ANTHROPIC_API_KEY` — see 1.9.4 for the billing-isolation rationale. This is the real throughput fix for large backfills (the per-event push coalescing in 1.9.1 was a genuine but secondary inefficiency).

## [1.9.1] — 2026-05-24

### Fixed

- **Proxy curation now pushes once per curate-batch instead of once per event (#66).** The `think serve` curate drain processes a batch of events, each writing memories and (previously) notifying the push-debouncer individually. Because curation writes are spaced by LLM latency (seconds), they always outran the debouncer's 500 ms window, so the proxy did a full `git pull --rebase` + commit + push round-trip to the shared cortex branch **per event** — those serialized git ops dominated each scheduler tick and throttled curation to ~10× below its ceiling on large backfills. The drain now suppresses the per-event push and fires a single batch push after the whole batch (one `git add -- <cortex>` stages everything written during the drain), cutting git round-trips ~Nx and shrinking cortex commit history to one commit per batch. Surfaced during the Phase 3 anglepoint-engineering backfill.

## [1.8.2] — 2026-05-23

### Added

- **`THINK_POLL_TIMEOUT_SECONDS` — configurable per-poll timeout for `think serve`.** The scheduler aborts any single connector poll after a fixed budget (default 60s). Because the GitHub connector enriches every fetched closed item with several sequential API calls, a repo with many items in the ingest window can blow past 60s, and a timeout discards the entire poll with **no** cursor progress — so such a repo never backfills (it times out identically every tick). Operators can now raise the budget (e.g. `THINK_POLL_TIMEOUT_SECONDS=300`) so large backfills complete; unset preserves the 60s default. Unit is seconds, matching `THINK_POLL_INTERVAL_SECONDS`; validated as a positive integer at boot. (Phase 3 / AGT-410 — needed for repos with >100 closed PRs since the ingest cutoff.)

## [1.8.1] — 2026-05-23

### Added

- **`THINK_GITHUB_INGEST_SINCE` — an ISO-8601 ingest floor for the GitHub connector.** When set, a fresh subscription only ingests issues/PRs updated on/after the cutoff (it becomes the `since` floor, so no per-subscription cursor seeding is needed) and skips releases published before it. A subscription whose cursor has already advanced past the floor keeps its progress — the floor never rewinds. Malformed values are ignored. This makes a date-limited backfill of a large org cheap and clean: it bounds the historical volume and, because GitHub's `/releases` endpoint has no `since` parameter, it's also the only date gate that keeps CI auto-tag releases (e.g. a repo that publishes `v2.x.x` on every deploy) out of the cortex. (Phase 3 / AGT-410 prep.)

## [1.8.0] — 2026-05-23

### Added

- **The GitHub connector now walks every page of a repo's closed issues/PRs (and releases), so backfilling a large org no longer silently stalls or skips.** Previously each poll fetched a single page (`per_page=100`) and advanced the `since` cursor by +1ms unconditionally — a busy repo drained one page per tick, and because GitHub's `updated_at`/`since` are *second*-granularity, a run of >100 items sharing one second across a page boundary could be skipped permanently. The connector now follows `Link: rel="next"` within a tick, bounded by a per-tick page cap and an `X-RateLimit-Remaining` floor so a heavy backfill can't exhaust a PAT mid-walk. It only bumps the cursor +1ms once it has fully drained *and* enriched everything; otherwise it resumes from the exact boundary second and lets the `events` unique index dedup the harmless overlap. A rate-limit hit mid-walk now returns the partial batch with a resumable cursor instead of discarding the tick. New env knobs: `THINK_GITHUB_MAX_LIST_PAGES` (default 10), `THINK_GITHUB_RATE_FLOOR` (default 200). Paginated `Link` URLs are followed only on the same origin as the API base, so a crafted `Link` header can't forward the PAT to another host. This is the prerequisite for expanding proxy ingestion to large orgs (Phase 3). (AGT-409)

### Changed

- **Type errors now block merges.** The repo's `build` (tsup/esbuild) and `test` (vitest) steps never ran `tsc`, so 20 strict-mode type errors had accumulated on `main` unnoticed. All are fixed, and a `typecheck` script (`tsc --noEmit`) is now a required stamp check on `main` — type regressions can no longer land silently.

## [1.7.0] — 2026-05-22

### Added

- **Ingested GitHub PRs and Slack threads now land in memory at their real date, not the import time.** Previously every curated memory was stamped with the moment the proxy processed it, so backfilling a source's history would pile all of it into "now" — and because recall weights recent memories more heavily, years-old PRs would surface as if they just happened. Now a PR's merge/close date (and a Slack thread's date) becomes the memory's timestamp, so historical items sort to their true place and recall ranking stays trustworthy. Live ingestion is unchanged (still stamped at processing time); only items with a clean source date override it, and anything missing or malformed falls back to processing time. This is the prerequisite for safely backfilling an older org's PR history and, later, importing old Slack threads.

  Implementation: new `EventInput.occurredAt?` (ISO-8601) populated by the GitHub connector (`merged_at ?? closed_at` for PRs, `closed_at` for issues, `published_at` for releases) and the Slack connector (thread root time); persisted on a new nullable `events.occurred_at` column (additive migration); `cortex-writer` sets `ts = occurredAt ?? now()` with a `Date.parse` validity guard so an unparseable override falls back rather than corrupting `ts`.

## [1.6.0] — 2026-05-22

### Fixed

- **Union merge driver is now set in `.git/info/attributes`, not just committed `.gitattributes` — fixes the rebase bootstrap deadlock from 1.5.0.** 1.5.0 committed a `.gitattributes` (`*.jsonl merge=union`) onto cortex branches, but that alone cannot bootstrap itself: during `git pull --rebase`, git reads merge attributes from the *checked-out* tree, which is the `onto` (origin) commit — and origin doesn't carry the new `.gitattributes` yet. So the very rebase trying to introduce the driver runs *without* it and still throws a conflict on a divergent page. (Observed live: the proxy logged "added union merge driver" and then "Rebase conflict" on the same cycle.) The fix is `.git/info/attributes` — git's per-repo, **non-committed** attributes file, consulted for every merge/rebase regardless of which commit is checked out. It's active immediately, so the first reconciling push succeeds.
  - New `ensureLocalUnionMergeAttribute()` writes `*.jsonl merge=union` to `.git/info/attributes` (idempotent; no-op outside a normal `.git` directory — worktrees and test fixtures are skipped).
  - Wired into `ensureRepoCloned` (both fresh-clone and existing-clone paths, so clones created before this self-heal), `ensureUnionMergeAttribute` (CLI/daemon write path), and the proxy's `push-debouncer`.
  - The committed `.gitattributes` from 1.5.0 is kept and still useful: once a node's *local* driver lets the first push land, the committed file rides along to origin and propagates the mapping to every other clone (including ones running older versions — the `union` driver is built into git and honored from a pulled `.gitattributes` thereafter). Local file = bootstrap + this node; committed file = propagation to all nodes.
  - Validated end-to-end on the Railway proxy: after `.git/info/attributes` was present, the previously-conflicting `cortex/engineering` pushes succeeded and `HiveDB Proxy`-authored commits landed on the team cortex.

## [1.5.0] — 2026-05-22

### Fixed

- **Cortex branches now carry a `union` merge driver for `*.jsonl`, so divergent nodes reconcile without losing data.** Page numbers (`000006.jsonl`) are assigned from the *local* highest-page-on-disk, but the page namespace is *global* (the shared cortex branch). Any node whose local view has drifted — a laptop returning from a long offline stretch, a crashed daemon, a proxy that was on the wrong branch — mints a page number that already exists on the remote with *different* content. Without a union driver the `pull --rebase` before each push conflicts, and naive resolution (`-X ours`/`theirs`) silently drops one side's lines. This change commits a `.gitattributes` (`*.jsonl merge=union`) onto every cortex branch; git's built-in `union` driver concatenates both sides on conflict, so concurrent appends reconcile losslessly (consumers already dedup by `id` and sort by `ts` on read).
  - `createOrphanBranch` stamps `.gitattributes` into a new cortex's *first* commit, so every clone is born union-merged.
  - Both write paths self-heal pre-existing branches: `appendAndCommit` (CLI/daemon) and the proxy's `push-debouncer` ensure the attribute is committed **before** their `pull --rebase`, so the very first reconciliation already benefits. Because the file lives on the shared branch, one node stamping it propagates to all others on pull.
  - New exports `UNION_MERGE_ATTRIBUTE` + `withUnionMergeAttribute(current)` (pure content-shaper) so the sync and async write paths emit byte-identical `.gitattributes`.
  - Tradeoff: a reconciled page can briefly exceed the soft `L1_PAGE_SIZE` rotation target (it now holds two nodes' lines). Cosmetic — size drives *when* to rotate, not correctness.
  - Discovered live on a Railway proxy co-writing `cortex/engineering` with an operator's local daemon: every `pull --rebase` threw a rebase conflict on the shared page until the union driver landed.

## [1.4.0] — 2026-05-22

### Fixed

- **Push-debouncer now pulls `--rebase` before pushing, with bounded retry on non-fast-forward.** The cortex branch (`cortex/<name>`) is a *shared* ref — the proxy is not the only writer; an operator's local daemon (or a second proxy) commits to the same branch. The push-debouncer did a bare `git push` with no preceding pull, so the moment `origin` carried any commit the local clone lacked, every push bounced with `! [rejected] … (fetch first)` and curated memories piled up locally, never reaching the team cortex. The CLI write path (`lib/git.ts:appendAndCommit` → `pullRebaseOrAbort`) already rebased before pushing; the proxy's `push-debouncer` path did not. Now `_executePush` rebases the just-made commit onto `origin/<branch>` (append-only JSONL rebases cleanly — distinct writers append distinct lines) and pushes, retrying up to 3 times if `origin` advances again in the window between pull and push. Rebase conflicts abort cleanly (no lingering rebase-in-progress) and surface a clear error; non-rejection push errors (auth, network) are surfaced immediately rather than spun on. This is the last of a sequence of proxy-write-path divergences from the proven CLI path (shebang `env -S` → curator-drain orchestrator → git identity → branch checkout in 1.3.0 → this); the proxy's commit-and-push cycle now mirrors `appendAndCommit`'s switch → pull-rebase → commit → push end to end. Discovered live on a Railway proxy whose pushes bounced indefinitely because an operator's local daemon was co-writing `cortex/engineering`.

## [1.3.0] — 2026-05-22

### Fixed

- **Daemon/proxy writes now switch to the cortex's branch before appending.** The L1 write paths (`sync-handler`, `compaction/apply`, `supersession/apply`, and the proxy `cortex-writer`) resolve every page to `<repo>/<branch>/<file>`, but the shared working tree only contains the *checked-out* branch's files. If something else had moved the tree to a different branch (an operator command, or an earlier write to another cortex), the append physically landed on that wrong branch and the push-debouncer committed it there. Each write now calls `ensureBranchCheckedOut(cortex)` first, and the push-debouncer re-establishes the branch before its `git add → commit → push` cycle in case a concurrent write switched the tree during the debounce window. No-ops when there is no `.git` repo (test fixtures).

## [1.2.0] — 2026-05-22

### Added

- **`think cortex migrate-layout [cortex]` — one-time move to the nested cortex layout.** Every cortex's git files (numbered memory pages, `long-term.jsonl`, `<peer>-retros.jsonl`) now live under a single per-branch subdir: `<repo>/<branch>/<file>`. Two write paths historically disagreed — the legacy `git-adapter` wrote flat at the branch root while the daemon + proxy paths wrote nested — leaving branches with files in both places and making `reindex --force` silently drop the nested pages (it listed via a non-recursive `ls-tree`). The migration command renumbers and relocates the flat files into the canonical subdir, preserving linear history: flat pages keep their numbers, pre-existing nested pages get bumped past them, and any non-canonical sibling subdir (e.g. a `hivedb/` dir on the `cortex/hivedb` branch) folds into the canonical path. Supports `--dry-run` and `--no-push`. Restores the originally-checked-out branch when it finishes so a running daemon keeps writing to the right tree.
- **`think serve` scheduler now drains uncurated events on every tick.** The pre-1.2.0 proxy pipeline landed terminal events in the `events` table but had no orchestrator to run `processTerminalEvent` over them — events would accumulate forever with `curated_at IS NULL`, no Claude calls would fire, and nothing would land on the team cortex. The drain pass now runs after each per-subscription poll cycle.
  - Reads up to `curateBatchSize` uncurated rows (default 10) and runs each through the existing curator → cortex-writer → mark-curated pipeline.
  - Per-event failures are isolated: one rate-limit / SDK error / malformed LLM response does not block the rest of the batch, and the failed row stays `curated_at = NULL` so the next tick retries.
  - Drain-infrastructure failures (a thrown config read, a sqlite error in `selectEvents`) are caught at the drain boundary and surfaced as `curate_skip_reason: 'error'`. They cannot escape into the surrounding tick loop or abort polls — the proxy stays alive even if curation breaks.
- **Operator can switch the active cortex against a running proxy.** `boot-entry.ts` wires the drain with a `getCortexName` closure that re-reads `config.cortex.active` on every tick, so `think cortex switch <new>` against a live proxy takes effect on the next tick without a restart. Setting it to `null` (no active cortex) cleanly skips the drain — diagnosed as `curate_skip_reason: 'no-active-cortex'`.
- **New `SchedulerOptions` fields:** `peerId`, `getCortexName`, `curateBatchSize`, plus `processEvent`/`selectEvents` test seams. All optional — schedulers constructed without `peerId`/`getCortexName` keep drain-off behaviour, so embedders that don't want the drain stay unaffected. `curateBatchSize` is clamped to `>= 1` so an operator typo (`0`, negative) does not silently disable the drain.

### Changed

- **Canonical cortex layout is now `<repo>/<branch>/<file>`.** `createOrphanBranch`, `appendAndCommit`, `migrateToBuckets`, `countBranchFileLines`, and the `git-adapter` push/pull paths all resolve cortex files through the branch subdir. `listBranchFiles` reads the union of the canonical subdir and the branch root (deduped by basename, canonical wins) so a cortex that has not yet been through `migrate-layout` stays readable instead of silently appearing empty; `readCortexFile` mirrors that with a read-side fallback (canonical first, then root). The legacy top-level `memories.jsonl` (pre-v2) remains the one intentional flat-layout read.
- **`TickReport` shape grew three required fields:** `poll_finished_at` (the timestamp after the poll loop finishes, before drain begins — operators alerting on poll-cycle latency should subtract `started_at` from this, not from `finished_at`), `curate_outcomes` (per-event drain results, always present, possibly empty), and `curate_skip_reason` (`'disabled-no-peer-id' | 'disabled-no-cortex-resolver' | 'no-active-cortex' | 'empty-queue' | 'error' | null` — `null` means the drain ran and touched at least one event; otherwise the reason it produced no outcomes). **Direct constructors of `TickReport` will need to supply these fields**; callers that consume reports returned from `tickOnce()` see the new fields automatically and can ignore them.
- **`finished_at` semantics widened.** Pre-1.2.0 it approximated poll-loop wall time. Post-1.2.0 it includes the drain pass, which can add up to `curateBatchSize` × LLM round-trip seconds per tick. **Operators monitoring poll latency on `finished_at - started_at` should migrate to `poll_finished_at - started_at`** to keep the prior signal. The total tick duration is now `finished_at - started_at`.

### Operational impact

- A properly-configured proxy (one passing `peerId` + `getCortexName` — i.e. anything booted via `runServe()`) now spends Claude tokens. First poll after a fresh subscribe fetches every closed PR/issue/release (GitHub's no-`since` semantics), so expect a one-time backfill burst of ~1 Sonnet call per item. Steady state is ~1 call per new closed item afterwards. Tighten via `curateBatchSize` if the per-tick LLM-spend ceiling matters.
- The 9-test scheduler-drain suite covers the 5 skip reasons (including the new `'error'` infrastructure-failure path), happy-path ordering, batch-size pass-through + clamp, per-event failure isolation, dynamic cortex resolution, and the `poll_finished_at`/`finished_at` separation.

## [1.1.0] — 2026-05-22

### Added
- **Forward slashes are now allowed in cortex names.** `sanitizeName` previously rejected anything outside `[a-zA-Z0-9_-]`, which flattened namespaced names (e.g. `cortex/engineering`) into single-segment strings. The regex now also permits `/` while keeping the path-traversal guards (`..`, `//`, `\\`, leading/trailing `/` all still rejected). `getCortexDb` now calls a new `ensureCortexParentDirs(name)` helper so the nested on-disk DB path (`<index>/cortex/engineering.db`) gets its parent directory created before SQLite tries to open the file. Lets cortex names mirror namespaced git refs without forcing a separate branch-name mapping.
- **Notion source connector** (AGT-395, think-proxy-events Phase 4). `think serve` now ships a `notion` connector that emits a terminal event each time a subscribed Notion page is observed with a configured "canonical" property asserted (default: a checkbox named `canonical` set to `true`). Subscription pattern accepts `db:<database-uuid>` (recommended; uses `databases.query` with a `last_edited_time` filter) or `ws:<alias>` (workspace-scoped search). Re-canonicalization after an edit emits a fresh terminal event under the same `episodeKey`, so each settled version becomes its own curated memory while recall groups them. Credential is a Notion internal-integration token stored via the existing vault surface (`THINK_NOTION_PAT` env var or stdin). See `packages/cli/docs/serve.md` for the canonical-page team convention and pattern grammar.
- **`slack` source connector for `think serve` (AGT-394, think-proxy-events Phase 4).** Adds an opt-in capture path for settled Slack threads. Slack threads have no native "closed" state, so capture is gated on a **team convention**: a designated reaction on the thread ROOT (default `lock` — bare reaction name, no colons; configurable via `THINK_SLACK_CLOSING_REACTION`) signals "this thread is settled — curate it now." On detection the connector fetches the thread via `conversations.replies` (first 100 messages; `has_more: true` is surfaced in the payload when the thread is longer than that — pagination is a v2 follow-on) and emits one terminal event keyed `slack:<workspace>:<channel>:<thread-ts>`, payload carrying participants (user IDs), message text in order, and the time range. Per poll the connector walks `users.conversations` (channels the bot is a member of) → `conversations.history` (most recent page per channel) → for each thread root carrying the closing reaction not already in the cursor's `emittedThreadKeys` set, `conversations.replies` to fetch the thread. Cursor is `{ emittedThreadKeys: string[] }`, FIFO-trimmed to 500; below the cap, dedup falls through to the events table's `events_sub_id_unique`. `verifyCredential` probes `auth.test`. Subscription `pattern` is a free-form workspace label (no slash semantics, just an `episodeKey` namespace). Required bot scopes: `channels:history`, `groups:history`, `channels:read`, `groups:read`, `reactions:read`. Adopting teams should announce the convention to their team; teams that don't adopt get nothing — no central infrastructure burden. See `docs/serve.md` for the operator runbook.

### Deprecated
- **`think subscribe poll` default behavior is now a deprecation no-op** (AGT-389, think-proxy-events Phase 3). The pre-think-proxy-events model had every machine poll the proxy and write external events into its own local engrams table, then individually curate them. The new model: the proxy curates centrally and publishes memories to a team cortex; team members `git pull` like any other cortex. The local engram-write path stays available behind a `--legacy-engrams` flag during the migration window so v2 installs don't break.

### Fixed
- **Bundled CLI shebang now uses `env -S`, unblocking Linux container deployments.** The dist banner was `#!/usr/bin/env node --no-warnings=ExperimentalWarning` (no `-S`). On Linux the kernel passes everything after `env` as a single literal arg, so GNU coreutils env (Debian 12 / 9.1 — every common container base) couldn't find a binary named `"node --no-warnings=ExperimentalWarning"` and fell back to exec'ing the next arg — the script itself — re-triggering the shebang dispatch. Result: infinite re-exec loop. `think serve` / `think --version` / `think --help` all hung at CPU pegged with no stdout. macOS BSD env silently tolerates the missing `-S`, which is why the bug never surfaced in dev. Surfaced during a Railway deploy of the proxy where the container reported Online for ~30 minutes with zero log output before `strace` revealed the loop. Fix: `tsup.config.ts` banner now emits `#!/usr/bin/env -S node --no-warnings=ExperimentalWarning`. Verified end-to-end on `node:22-bookworm-slim` — `think --version` prints instantly via the shebang path (vs. infinite loop before). `env -S` has been in GNU coreutils since 8.30 (Aug 2018), so no floor regression.

### Upgrade notes — migrating from local subscribe-poll to proxy-curated cortex pulls

Under the new flow, you no longer poll the proxy and write engrams locally. Instead, the proxy (running `think serve` with connectors enabled) curates terminal events from external sources and pushes memories to a team-shared cortex repo. Each team member adds that cortex to their local install once, and gets future memories via `think pull`.

**One-time migration**:

```sh
# 1. Add the team cortex (URL provided by whoever runs the proxy).
think cortex add <team-cortex-name> <git-url>

# 2. Pull existing memories.
think pull <team-cortex-name>

# 3. Remove the auto-subscribe LaunchAgent that ran `subscribe poll --quiet` every 600s.
think subscribe disable
```

**During the migration window** (while some team members are still on the old flow), the legacy path stays available:

```sh
think subscribe poll --legacy-engrams        # explicit opt-in to the old engram-write path
```

`--legacy-engrams` prints a soft notice each run so it doesn't quietly become the steady state. The flag will be removed in a future release once all team members have migrated.

**The auto-subscribe LaunchAgent** (`think subscribe install-agent`) continues to invoke `think subscribe poll --quiet`. Under the new default, that's a silent no-op — so installed agents will stop ingesting events without spamming the user. Run `think subscribe disable` to remove the LaunchAgent entirely once you've moved to `think pull <team-cortex>`.

---

## [1.0.3] — 2026-05-19

### Changed
- **Compaction + supersession moved to `claude-haiku-4-5` via forced tool_use.** alpha.11 tried Haiku for these two sites with freeform JSON output and hit 100% `validateShape` rejection (reverted in alpha.13 back to `claude-sonnet-4-6`). This release retries the Haiku swap with a different shape contract: each call now declares a `submit_compaction` / `submit_supersession` tool with a full `input_schema`, and `tool_choice: { type: 'tool', name: ..., disable_parallel_tool_use: true }` forces the model to call it. The Anthropic API enforces the schema server-side, so structural conformance is no longer the model's job. `validateShape` (compaction) and `parseSupersessionToolInput` (supersession) remain as belt-and-braces for business rules that an input_schema can't express: non-empty `compacted_text`, the `is_duplicate → empty supersedes` invariant, the topics cap at 4. Smoke test on personal corpus showed 13/13 compactions completing cleanly with synthesized fold-entries showing real narrative awareness, vs. the 100% permanent-skip rate of alpha.11.
- **Three lower-frequency LLM call sites also switched to `claude-haiku-4-5`.** These were drop-in model swaps — output is freeform prose or lenient classification with no strict JSON contract that would bite Haiku:
  - `lib/claude.ts` `generateSummary` — weekly 1:1 work-log markdown summary
  - `lib/curator.ts` `runConsolidation` — narrative consolidation of aging memories
  - `lib/retro-curator.ts` `runRetroDedupe` — binary equivalence classification (bad-parse already skips, no data-loss risk)

### Unchanged
- **`lib/curator.ts` `runCuration` stays on `claude-sonnet-4-6`.** The main curator decision loop synthesizes across a 50k-char context window of memories + long-term events + pending engrams and emits a multi-field structured output (`memories[]`, `purge_ids[]`, `long_term_events[]`). Reasoning depth is the limiting factor, not output shape; Haiku has not been validated for this kind of multi-stage long-context judgment in this codebase.
- **`commands/long-term.ts` `runBackfillBatch` stays on `claude-sonnet-4-6`.** Bulk historical curation that emits durable long-term events. Low frequency (one-time / on-demand) and high stakes (durable writes), so the cost-saving math doesn't justify the model change.

### Upgrade notes
- **Behavior change, not interface change.** No code that calls the affected modules needs to update. The `CompactionResult` / `SupersessionResult` types are unchanged.
- **Daemon must have `THINK_ANTHROPIC_KEY` (or the deprecated `ANTHROPIC_API_KEY`) in its env.** The daemon process inherits env at spawn time. As of 1.9.4, `THINK_ANTHROPIC_KEY` is the preferred key (it keeps think's billing isolated from other Anthropic tools in the same shell); `ANTHROPIC_API_KEY` is accepted as a deprecated fallback. If your shell exports either key conditionally (e.g. via a wrapper function), restart the daemon under that wrapper so it picks up the new variable.

---

## [1.0.2] — 2026-05-19

### Fixed
- **Daemon orphan-leak spawn race (#60).** Concurrent CLI invocations during the ~30s embed-model warmup window could each spawn their own daemon, because `connectDaemon()` decided whether to spawn based purely on socket connectivity. The loser kept running its compaction queue, pull loop, and resident embedding model independently of the supervised daemon — `think daemon stop` only terminated the supervised one, and orphans accumulated across a dev session (99 observed in one report). Each orphan held hundreds of MB resident and independently called `claude-sonnet-4-6` on its own backfill schedule. Fix: before spawning, `connectDaemon()` now (1) consults the PID file and skips the spawn if a daemon is already alive (mid-warmup), and (2) acquires an atomic `O_EXCL` spawn-mutex so concurrent CLIs serialize through one spawn instead of all racing it. Stale locks (dead holder PID or older than `SPAWN_TIMEOUT_MS`) are reclaimed automatically. No interface changes.

### Upgrade notes
- **Clean up pre-1.0.2 orphans.** The fix is preventative — it stops new orphans from being created, but does not terminate orphans already running from earlier sessions. After upgrading, run `pkill -f "dist/daemon/index.js"` (macOS/Linux) to terminate any leftover daemons, then `think daemon start` to spawn a fresh supervised one. `think daemon stop` alone will only terminate the supervised daemon and leave the orphans behind.
- **New state file.** `~/.think/daemon.spawn.lock` may appear briefly in `~/.think/` during daemon startup. It is held only while a CLI is in the spawn-or-connect retry loop and is removed automatically on success or timeout — safe to delete if found stale.

---

## [1.0.1] — 2026-05-19

### Fixed
- **`UserPromptSubmit` hook no longer SyntaxErrors at line 2** — Claude Code emitted `UserPromptSubmit hook error … :2` on every prompt for many users. Root cause: the bundled `dist/hooks/user-prompt-submit.js` had TWO shebangs. The source file started with `#!/usr/bin/env node`, and tsup's `banner.js` config prepends `#!/usr/bin/env node --no-warnings=ExperimentalWarning` on top of that. Node parses the FIRST shebang as a shebang line, then hits the SECOND `#!` on line 2 — which is a SyntaxError under ESM. The hook crashed before any logic ran. Fix: remove the source-file shebang from `src/hooks/user-prompt-submit.ts`; the tsup banner is the canonical shebang and is already correct. After upgrading, the hook loads cleanly and writes either `additionalContext` (when recall returns hits) or `{}` (fail-open).
- **Script-detection guard hardened to handle symlinked paths.** The same hook entry's `if (fileURLToPath(import.meta.url) === process.argv[1])` guard would silently fail when either path traversed a symlink (e.g. macOS `/tmp` → `/private/tmp`, or any nvm-global setup where the binary lives behind a `lib/` symlink). `main()` was never invoked in those cases, the script exited 0 with no output, and Claude Code surfaced it as the same `:2` error. Both sides are now `fs.realpathSync`-normalized before comparison — same idiom as the `daemon/index.ts` fix in alpha.7. Together with the shebang fix this closes the entire family of "hook script silently misbehaves on macOS" failures.

---

## [1.0.0] — 2026-05-19

The v3 architecture — vector recall, write-time compaction, and a resident daemon — graduates from alpha to stable. Same code path as `1.0.0-alpha.14`, dropping the prerelease suffix and flipping the npm `latest` tag from `0.6.12` to `1.0.0`.

### What's in 1.0
- **Vector recall** via the resident `bge-small-en-v1.5` embedding model. `think recall <query>` returns semantically similar entries even when query and stored text share no vocabulary. FTS5 keyword search remains as `--no-embed` and as the automatic fallback when the embedding model is unavailable.
- **Write-time compaction** folds new memory entries into a one-line summary that bakes the relevant trajectory in, via `claude-sonnet-4-6` (see alpha.13 for the alpha-period Haiku experiment + revert). Compacted entries supersede their raw inputs in default recall; `--full` surfaces the originals.
- **Resident daemon** at `~/.think/daemon.sock` holds the embedding model in memory after the first launch (~30s OS-cache-cold, otherwise instant on subsequent spawns). Every CLI command reuses the same daemon process. `think daemon start|stop|status` exposes lifecycle.
- **Agent integration**: `think hook install` wires a `UserPromptSubmit` hook into Claude Code so context is auto-injected on every prompt. `think mcp install` registers an MCP server exposing `think_recall`, `think_sync`, and `think_expand` as tools the agent can call mid-conversation.
- **Cross-cortex federation**: `think recall --scope accessible` (the default) queries all locally-cloned cortexes in parallel and merges results. `--scope active` constrains to the active cortex.
- **Filter flags** on `think recall`: `--kind memory|retro|event`, `--topic <topic>`, `--since <iso-date>`, `--limit <n>`, `--full`, `--json` (with the documented entry schema: `id, ts, cortex, kind, content, topics, supersedes, compacted_from, similarity, activity_seq`).
- **Three kinds**: `think sync` writes a memory, `think retro` writes durable wisdom about a codebase, `think event` writes a milestone/decision. All routed through the daemon.

### Upgrading from v0.6.x
Run `npm install -g @openthink/think` to upgrade. The first interactive run prompts to consolidate `~/.think/engrams/` into `~/.think/index/` (the v3 storage location). Existing JSONL data in `~/.think/repo/` is read-compatible; the daemon's first launch backfills the L2 vector index. v0.6.x commands all continue to work; the daemon-routed equivalents are recommended.

### Upgrading from an alpha install
If you installed via `npm install -g @openthink/think@alpha`, your install is pinned to the `@alpha` dist-tag and will NOT pick up the stable `1.0.0` automatically. Switch tags explicitly:

```sh
npm install -g @openthink/think     # or @latest — both resolve to 1.0.0 now
```

### Stable known issues (file GitHub issues if you hit these)
- `think audit` reports "No sync activity" against v3 data — v2 audit-log path needs updating.
- `--scope all` is documented but not yet wired to remote-peer federation; the CLI emits a `note:` warning each time it's used and the daemon falls back to `--scope accessible` (queries all locally-cloned cortexes).
- `think hook install` / `think mcp install` no-op when an existing entry is present but stale (e.g. left over from an alpha install pointing at a different install prefix). Re-running these commands does not refresh; a `--force` flag is on the roadmap. **Interim workaround**: remove the existing `think` entry from `~/.claude/settings.json` (hook) or `~/.claude.json` (MCP), then re-run the install command.

---

## [1.0.0-alpha.14] — 2026-05-18

### Fixed
- **`push-debouncer` and `proxy-subscribe` log lines now reach `daemon.log`** — alpha.13 extended the dual-write pattern (stderr + `daemon.log`) to `compaction-queue` only. Real-corpus testing by a personal-machine test agent confirmed the other two logging subsystems were still silent: `grep -c 'push-debouncer' daemon.log` returned 0 on a running alpha.13 daemon. Root cause: both modules had local `log()` functions writing only to `process.stderr`, which the detached daemon discards. Fix: a shared `daemon/log.ts` helper (`daemonLog(subsystem, msg)`) is extracted and wired into all three subsystems — `compaction-queue`, `push-debouncer`, and `proxy-subscribe` — replacing the per-module stderr-only implementations. Every future subsystem gains the dual-write pattern for free by calling `daemonLog`.
- **Successful compaction is now visible in `daemon.log`** — the `processJobWithRetry` success path called `setCompactionStatus(..., 'completed')` with no log line, so a working compaction produced no trace in `daemon.log`. Operators saw backfill and triage-skip messages but never "compacted entry X". A single `log('compaction completed: entry=… cortex=…')` line is now emitted after `setCompactionStatus('completed')` returns.
- **`think reindex` `kind`/`topics_json` backfill confirmed correct** — a test agent reported that pre-alpha.10 entries still showed `kind = NULL` after `think reindex`. Code review confirmed the reindex command already uses `INSERT OR REPLACE` with both `kind` and `topics_json` sourced from L1 JSONL (`parseMemoriesJsonl` defaults `kind` to `'memory'` for v2-era entries that omit the field). The report was a misdiagnosis — the fix shipped in alpha.10 is intact and correct. No code change needed; documented here so the record is clear.

---

## [1.0.0-alpha.13] — 2026-05-18

### Fixed
- **Compaction queue log lines now reach `daemon.log`** — the daemon spawns detached with `stdio: 'ignore'`, so compaction-queue messages written via `process.stderr.write` (the worker's `log()`) were going to `/dev/null` in production. Result: 100%-failing compaction was completely invisible to users — entries silently piled up with `compaction_status = 'permanently_skipped'` (content-fault) and no log evidence outside `--foreground` mode. The `log()` function in `daemon/compaction/queue.ts` now appends to `daemon.log` in addition to stderr, so detached runs leave a permanent record.
- **Compaction now strips markdown code fences before `JSON.parse`** — mirrors the supersession path, which has had this defensive parse since AGT-303. Even with the schema-respecting prompt, models occasionally wrap structured output in ``` fences; tolerating it costs nothing and prevents a legitimate response from being marked `response_invalid`.

### Reverted
- **Compaction and retro-supersession switched back from `claude-haiku-4-5` to `claude-sonnet-4-6`.** alpha.11 moved both LLM call sites to Haiku 4.5 for cost containment. Real-corpus testing showed Haiku's output failed the `validateShape` JSON contract on **100%** of compaction calls — every entry hit `permanently_skipped` (content-fault), no compactions ever completed, and the cost saving turned into pure waste (Haiku still charges for the failed attempts). The detached-daemon observability bug above hid this failure: `[compaction-queue] [ERROR] compaction permanently skipped` lines existed only in foreground-mode stderr. Sonnet was the working baseline through alpha.10; restoring it brings compaction back to a known-good state. Haiku is worth revisiting only after the prompt has been re-engineered for smaller-model output conformance — likely via `tool_use` for forced-JSON output rather than relying on schema discipline in plain text.

### Unsticking entries marked permanently_skipped by alpha.11/alpha.12

If your daemon ran alpha.11 or alpha.12 with `THINK_LLM_CONSENT=1`, the corpus may have entries flagged `compaction_status = 'permanently_skipped'` from the failed Haiku attempts. To allow them to retry on Sonnet:

```sh
THINK_DIR="${THINK_HOME:-$HOME/.think}"
for db in "$THINK_DIR"/index/*.db; do
  sqlite3 "$db" "UPDATE memories SET compaction_status = NULL WHERE compaction_status = 'permanently_skipped'"
done
# Restart the daemon to re-scan and enqueue:
think daemon stop && think daemon start
```

---

## [1.0.0-alpha.12] — 2026-05-18

### Fixed
- **Engrams→index consolidation prompt now works on macOS zsh** — on alpha.11, pressing Enter at the "Press Enter to consolidate, or Ctrl-C to cancel:" prompt was silently treated as a cancellation, causing the prompt to re-fire on every subsequent `think` invocation and the consolidation to never happen. Root cause: `fs.readSync(0, …)` throws `EAGAIN` (errno -35) on macOS when npm or the shell puts stdin into non-blocking mode before the process starts; the catch block treated any throw as Ctrl-C. The fix reads confirmation from `/dev/tty` (the controlling terminal) via `execSync('head -n 1 < /dev/tty')` instead — `/dev/tty` is always in canonical blocking mode regardless of what has been done to stdin, so Enter is reliably accepted and only a real Ctrl-C (SIGINT) is treated as cancellation.

---

## [1.0.0-alpha.11] — 2026-05-18

### Changed
- **Compaction and retro-supersession switched from `claude-sonnet-4-6` to `claude-haiku-4-5`** during alpha for cost containment. A real-corpus smoke test came in at ~$0.07 per Sonnet compaction call; at team scale (10 people × ~30 compactions/day each, post-triage-gate) that's roughly $300/mo of LLM spend on a single subsystem before any real-world signal on whether the corpus benefits from Sonnet-class quality. The compaction task is structured rewrite with a JSON-schema-validated output and a supersession judgment — Haiku is acceptable here with the trade-off that hairy multi-entry trajectories may be flattened or over-superseded. Re-evaluate after real-corpus A/B with usage data on hand. Source comments in `daemon/compaction/call.ts` and `daemon/supersession/call.ts` document the revisit trigger.

---

## [1.0.0-alpha.10] — 2026-05-18

### Fixed
- **Sync now writes `kind` and `topics_json` to L2** — entries synced via `think sync` were missing `kind` and `topics_json` in the L2 SQLite index (the columns existed from migration 14 but the INSERT in `sync-handler.ts` never populated them). All new synced entries now have `kind` and `topics_json` set immediately. Pre-alpha.10 entries have `kind = NULL`; run `think reindex <cortex>` to backfill `kind` and `topics_json` on entries synced before this release. The `sync` RPC no longer emits advisory `warnings` for non-memory kinds or topics; these limitations have been resolved.
- **Recall RPC response now includes `activity_seq`, `compacted_from`, and `supersedes`** — the `recall` daemon RPC (used by `think recall --json` and the `think_recall` MCP tool) was silently dropping three fields from every result entry. `activity_seq` is now always present (null for pre-backfill rows). `compacted_from` is populated for compacted entries via a single batched `compaction_links` query (not N+1). `supersedes` equals `compacted_from` for compacted memory entries, and `[]` for raw entries.
- **`think reindex` now backfills `kind` and `topics_json`** — the reindex command reads `kind` and `topics` from L1 JSONL and writes them to L2 via `INSERT OR REPLACE`, so running `think reindex <cortex>` after upgrading to alpha.10 fully repairs the L2 index for existing data.

### Known limitation
- **`--since` filter interacts with vector overfetch** — recall does: vector search → top-K candidates → filter by `since`/`kind`/`topic`. If filters reject most of the top-K, results can be sparse even when many matching entries exist. Workaround: increase `--limit` to widen the candidate pool.

---

## [1.0.0-alpha.9] — 2026-05-18

### Fixed
- **`think hook install` now writes the correct Claude Code hook schema** — the previous shape (`{ type: 'command', command: '/abs/path/user-prompt-submit.js' }` at the top level of `UserPromptSubmit`) is a flat structure that Claude Code's `/doctor` rejects. The correct shape is a matcher-group wrapper: `{ matcher: '', hooks: [{ type: 'command', command: 'node "…"' }] }`. An empty-string `matcher` means "always fire", which is correct for `UserPromptSubmit` context injection. This was a silent bug — the hook was written to settings but never executed by Claude Code.
- **`think hook install` now prefixes the hook command with `node`** — Claude Code executes `command` via shell. A bare `.js` path (no interpreter) silently failed; the command is now `node "/abs/path/user-prompt-submit.js"` with the path quoted to handle spaces in install prefixes.
- **Migration: `think hook install` self-heals existing broken entries** — users on alpha.4–alpha.8 already have the flat shape on disk. Re-running `think hook install` on alpha.9 detects any existing entries referencing `user-prompt-submit.js` (in either the old flat shape or the new matcher-group shape), removes them all, and writes exactly one correct entry. Unrelated `UserPromptSubmit` hooks are preserved. The operation is idempotent: running install multiple times produces exactly one entry.
- **`think hook uninstall` also clears old flat-shape entries** — the removal path now recognises both the old flat shape and the new matcher-group shape, so `uninstall` is a reliable cleanup regardless of which alpha version originally wrote the entry.

---

## [1.0.0-alpha.8] — 2026-05-18

### Fixed
- **`think recall` now actually uses the daemon's vector search.** The headline v3 feature — semantic similarity recall via `bge-small-en-v1.5` — was unreachable from the CLI: every `think recall <query>` call went straight to local FTS5 keyword search regardless of whether the daemon was running, because the AGT-289 daemon-routing hook in `commands/recall.ts` was left as a placeholder comment ("Currently FTS is the only path"). Vector search worked correctly when invoked through the `think_recall` MCP tool, but not from the CLI. The fix wires `commands/recall.ts` to `connectDaemon()` and the daemon's `recall` RPC, with the existing FTS5 path retained as a fallback when (a) the user passes `--no-embed`/`THINK_NO_EMBED=1`, (b) the daemon spawn/connect fails, or (c) the daemon itself auto-falls-back to FTS (embedding model unavailable, surfaced as `note: semantic recall unavailable …`). All daemon-only flags (`--kind`, `--topic`, `--since`, `--include-superseded`, `--scope`) now apply on the primary path; the FTS fallback continues to warn that they are no-ops in degraded mode. The `--full` flag, `--json` output, and the AGT-318 kind-grouped formatter all route through the daemon path. End-to-end: a query like "experimental prototype status" against a corpus containing "experimental, non-production prototype" now returns semantic matches under default mode and zero matches under `--no-embed`, confirming the two paths are doing what their names say.

---

## [1.0.0-alpha.7] — 2026-05-18

### Fixed
- **Daemon: bind socket *after* warmup, not before.** alpha.6 made the daemon log "ready" only after the model was loaded, but the listening socket was still bound at the top of startup. Clients connected during warmup and their RPC handlers awaited the same warmup promise, blowing through the CLI's 30s per-call timeout exactly as before. The real fix is to defer `bindServer()` until after warmup completes — then there is no socket for the CLI to connect to during the warmup window, and the CLI's spawn-or-connect retry loop (already bumped to 90s in alpha.6) naturally absorbs the wait. The PID file is still written *before* warmup so a second `think daemon start` racing during warmup sees the daemon process and waits instead of double-spawning. End-to-end: cold spawn sync ~4s on warm OS page cache (~38s on a fully-cold cache, once per OS lifetime), every subsequent sync ~400ms.

---

## [1.0.0-alpha.6] — 2026-05-18

### Fixed
- **Daemon: block "ready" until embedding model is loaded** — alpha.5 added `warmupEmbedModel()` as a fire-and-forget after the daemon logged "ready", which left the root cause untouched: if a `think sync` arrived during the ~34s warmup window, it blocked on the same in-flight `getPipeline()` promise and the CLI's 30s call timeout fired before the model finished loading. The fix promotes warmup to a blocking `await` that runs *before* the "ready" log line. The daemon logs `embed-model: loading…` at startup, then `embed-model: loaded (…, 34259ms)` once the model is resident, then `think daemon ready`. If warmup fails (optional dep missing, ONNX ABI break), the daemon still becomes ready in FTS-only mode and logs a `WARN` — the existing FTS fallback in the sync handler handles the missing-embed case gracefully. The CLI's spawn-or-connect retry window (`SPAWN_TIMEOUT_MS`) has been bumped from 5s to 90s to accommodate the now-blocking startup.

---

## [1.0.0-alpha.5] — 2026-05-18

### Fixed
- **Daemon: pre-load embedding model at startup** — the first `think sync` after daemon start previously triggered a cold load of `Xenova/bge-small-en-v1.5` (~30 s even with the model cached on disk), hitting the CLI's 30 s call timeout and falling back to a v2-shape local write. The daemon now kicks off `warmupEmbedModel()` as a fire-and-forget immediately after binding its socket and logging "ready". The socket bind (and the "ready" log) happen before model load, so spawn-or-connect latency is unchanged. Any sync call that arrives during warmup awaits the same in-flight load via the existing `pipelinePromise` singleton — no duplicate model instantiation, no race.
- **engrams/ consolidation: decide for the user, not at them** — the "both engrams/ and index/ exist" warning was printed on every CLI invocation, putting file-management burden on users. The new behaviour: if stdin is a TTY, think prints a single clear prompt (with an explicit IRREVERSIBLE warning and a Ctrl-C escape hatch), blocks synchronously for the user to press Enter, then moves all `.db` files from `engrams/` into `index/` and removes `engrams/`. For cortex DBs that exist in both dirs, `index/` (v3 canonical) is kept and the `engrams/` copy is backed up to a timestamped `engrams-backup-<ts>/` sibling so the user can recover it. In non-interactive sessions (hooks, MCP, scripts) the check is silently skipped — the next interactive `think` invocation will handle it.

---

## [1.0.0-alpha.4] — 2026-05-18

### Fixed
- `think hook install` and `think mcp install` now resolve the correct dist paths on a global npm install (`npm install -g @openthink/think`). Both commands were using `process.argv[1]`-based path math which resolves to the `bin/` symlink directory instead of the `dist/` directory, producing errors like `hook script not found at …/bin/hooks/user-prompt-submit.js`. Both resolvers now use the same package-root sentinel-walk pattern as `daemon-client.ts` (`fileURLToPath(import.meta.url)` + walking outward to find the `@openthink/think` `package.json`). The shared helper is extracted into `lib/pkg-paths.ts` to avoid duplication across the three callers.
- `think mcp install` (and `think mcp` stdio mode) now work on the published alpha. The MCP server entry point (`src/mcp/server.ts`) was missing from the tsup build configuration, so `dist/mcp/server.js` did not exist in the published package. It is now included as a first-class tsup entry alongside the daemon and hook entries.

---

## [1.0.0-alpha.3] — 2026-05-18

### Fixed
- `think recall` semantic similarity search now works on the published alpha. tsup was bundling `@huggingface/transformers` into a single chunk that stripped the native `onnxruntime-node` backend bindings, producing a broken runtime import (`listSupportedBackends is not a function`). The daemon's embed call caught the failure and the CLI silently fell back to writing v2-shape engrams that v3 `recall` does not query — recall always returned `note: no entries matched`. Mark the package `external` in `tsup.config.ts` so Node resolves it from node_modules at runtime, with its native binary siblings intact.

---

## [1.0.0-alpha.2] — 2026-05-18

### Fixed
- `think daemon start` (background mode) now works correctly on the published alpha (#58). Two compounding bugs were addressed:
  - The daemon binary path resolution used brittle `../..` relative math that overshot the package root under the bundled `dist/` layout, surfacing as `daemon binary not found at @openthink/dist/...` (missing the `/think/` segment).
  - The daemon entry exported `runDaemon` but didn't auto-execute when invoked as a script, so spawning `node <entry>` imported the module and silently exited with no daemon process. Foreground mode was unaffected.

---

## [1.0.0-alpha.1] — 2026-05-18

### v3 — Vector recall, write-time compaction, resident daemon (AGT-311 through AGT-323)

v3 is a major architectural redesign. Full design: [think-v3 project README](https://github.com/OpenThinkAi/think-cli/blob/main/docs/think-v3.md).

**Phase 0 (AGT-311):** L1/L2 schema extensions — kind, compacted_from, supersedes, topics, embedding column; v2 JSONL stays readable.

**Phase 1 (AGT-312):** Embedding pipeline — @huggingface/transformers wrapper (bge-small-en-v1.5), think reindex command.

**Phase 2 (AGT-313):** Daemon scaffold — Unix socket server, JSON-line protocol, auto-start on first CLI call, think daemon start|stop|status.

**Phase 3 (AGT-314):** Activity-based recency — stable activity_seq column, exponential-decay recency weighting in retrieval.

**Phase 4 (AGT-315):** Write commands through daemon — think sync, think retro, think event routed over socket.

**Phase 5 (AGT-316):** Write-time compaction — background queue, vector-gated triage (skips LLM when no similar candidates), compaction prompt, supersession links.

**Phase 6 (AGT-317):** Retro supersession check — async LLM-based conflict detection between retros; events accumulate unconditionally.

**Phase 7 (AGT-318):** Cross-cortex federation — parallel per-cortex queries, merged + re-ranked recall, cortex provenance in output.

**Phase 8 (AGT-319):** Sync push debounce + proxy-subscribe client — 500ms debounce on L1 writes, WebSocket subscribe client with polling fallback.

**Phase 9 (AGT-320):** Hook + MCP integration — UserPromptSubmit hook for per-prompt grounding, MCP server exposing think_recall/think_sync/think_expand; think init --hook and think init --mcp.

**Phase 10 (AGT-321):** v3 think init block — v3-aware CLAUDE.md init output with hook + MCP guidance; --hook/--mcp flags.

**Phase 11 (AGT-322):** v3 think brief — cortex-aware status report combining daemon health, recent memories, and retros; --cortex and --json flags; --kind/--topic/--since recall filters.

**Phase 12 (AGT-323):** Version bump to 1.0.0-alpha.1, README v3 overview, workflow alpha-tag fix, release/v1.0.0-alpha branch cut.


### Upgrading from v0.6

**Install:** `npm install -g @openthink/think@alpha`

The alpha label is deliberate — v3 ML features (vector recall via
`@huggingface/transformers`, daemon-resident embedding model) are
opt-in and experimental. v2 storage is read-compatible; first launch
reindexes automatically and all existing JSONL entries are preserved.

**Removed flags:** `--no-sync` is deprecated (replaced by `--no-push`).
A deprecation warning is emitted on use; `--no-push` is the forward path.

**Optional ML dependency:** semantic recall requires
`@huggingface/transformers@4.2.0` (shipped as an optional dependency).
Without it, `think recall` falls back to full-text search with no data
loss. The daemon startup message tells you if the model is unavailable.

**Two Anthropic SDKs in the dependency tree:** `@anthropic-ai/claude-agent-sdk`
drives all interactive LLM calls (recall curator, retro extraction), gated
behind the `THINK_LLM_CONSENT` guard. `@anthropic-ai/sdk` is used directly
for background daemon operations (compaction, supersession) that run without
a live Claude session. Both are intentional; neither is being phased out.

---

## [0.6.12] and earlier

See git log for v0.x history.

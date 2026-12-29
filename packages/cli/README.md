<!--
  GENERATED FILE — do not hand-edit.

  This is the repo root README (../../README.md), regenerated for npm's
  package page by `npm run gen:npm-readme` (packages/cli/scripts/gen-npm-readme.ts),
  which runs automatically in `prepack`. Relative links are rewritten to
  absolute GitHub URLs, because npm's package page has no repo tree to
  resolve them against. Edit the root README instead, then regenerate.

  This content tracks whatever version packages/cli/package.json names at
  publish time (see that script file for why a version bump is out of
  scope here) — it is not a claim that THIS package.json's version matches.
-->

# think

Local-first CLI that gives AI agents persistent, searchable memory.

`@openthink/think` — **vector recall**, **tags**, **resident daemon**. Writing a memory only stores it and embeds it on your machine: no model is called, and no memory is ever rewritten, replaced or hidden. Three commands do the reading:

| Command | Who runs it | What it does |
| --- | --- | --- |
| `think recall` | an agent | Searches all memories. Read-only. |
| `think tag` | an agent | Records which recalled memories had real value for that search. |
| `think about` | the hook, or an agent | Returns the memories tagged under similar searches. Reads tags only. |

Vectors come from a resident `bge-small-en-v1.5` embedding model, so the right entry comes back even when the vocabulary doesn't overlap. The daemon holds the model in memory and serves CLI calls over a Unix socket, so there is no cold start per recall. A Claude Code `UserPromptSubmit` hook and an MCP server both talk to that same daemon. Full design: [docs/architecture.md](https://github.com/OpenThinkAi/think-cli/blob/main/docs/architecture.md).

## Install

Requires **Node 22.5+** (uses `node:sqlite`).

```bash
npm install -g @openthink/think
```

**Upgrading?** `think update` moves any earlier version to the current one. [Upgrading to 4.0](#upgrading-to-40) lists what 4.0 removed and what it changes for you without being asked; [Upgrading to 3.0](#upgrading-to-30) covers the release before it. A store from 0.6.x is read as-is: the first daemon launch reindexes it into the vector index (one-time, typically under a minute on a real-size corpus).

> **Claude subscription.** think's LLM work — summaries, the dashboard, the long-term digest — defaults to Anthropic through the [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk), distributed under Anthropic's commercial terms, so a subscription is needed out of the box. Point those operations at your own model instead and nothing calls Anthropic — see [Choosing which model runs what](#choosing-which-model-runs-what). Recording and recall never call an LLM at all.

## The contract

> **Every write is a memory or an event, and every one of them goes through the resident daemon.** There is no other write tier.

Two kinds, three write commands (`think retro` writes a memory with its repo as a topic). Reads go through the same daemon, so a write can be recalled as soon as it is indexed.

```bash
# Writes
think sync "shipped the auth fix"                     # memory — something you did
think event "Decided to drop the Redis cache"         # event — a decision, deploy, incident, milestone
think retro "hub tests need TEST_DATABASE_URL set"    # memory, with the topic repo:<this repo>

# Reads
think recall "auth token rotation"                    # search all memories and events
think about "auth token rotation"                     # the memories tagged under similar searches

# Tags (local to this machine)
think tag "auth token rotation" 019a3f2c 019a41d7     # these two recalled memories had real value
think untag 019a3f2c                                  # remove a memory's tags (--all clears the cortex's)

# The daemon, and the two surfaces that talk to it
think daemon status                                   # running state, pid, socket path, version
think hook install                                    # Claude Code hook → on every prompt, the memories tagged under the session's searches
think mcp install                                     # MCP server → recall, tag and about as tools

# Health
think doctor                                          # what's broken on this machine, and what --fix can repair
```

The daemon starts itself on the first CLI call and stays resident. `think daemon start|stop|status` is there when you want to drive it by hand.

### When the daemon is down

`think sync`, `think event` and `think retro` never fail silently and never write somewhere nothing reads. The entry goes to the cortex's L1 outbox; the daemon drains and indexes it on its next start. You get one line on stderr, even under `--silent`:

```
  note: daemon unavailable — wrote to L1; it will be indexed on next daemon start
```

If even that write is impossible, the command exits non-zero rather than reporting a write that didn't happen.

## Recall, tag, about

**`think recall "<search text>"` searches.** It ranks every memory and event by similarity to the search text and by recency relative to the other candidates, and returns the top 8 (`--limit`). Nothing is left out: no memory is hidden. By default recall does not read tags; with `recall.tagBoost` set, a memory tagged under similar searches ranks higher, and `recall.tagRescue` lets one come back from below the relevance floor ([tuning](https://github.com/OpenThinkAi/think-cli/blob/main/docs/tuning-tags.md#what-can-be-changed)). The response starts with a `search: "..."` line and shows a short id after each entry's date. Piped output (what an agent sees) wraps each entry in `<recall-result>` delimiters and ends with the `think tag` command for that search, ready to fill in. `--json` prints `{"search": "...", "results": [...]}`.

**`think tag "<search text>" <id>...` records what was worth finding.** An agent runs it after a recall, with the same search text and the ids of the few memories that had real value: not everything returned, and not everything relevant. A tag is one row in a local table: the search text, its embedding, one memory id and the time. Ids may be shortened as recall prints them. Every id must match exactly one live memory, or the command fails and writes nothing. Tagging the same memory under the same search text again refreshes that tag. There is no negative mark; `think untag <id>...` removes a memory's tags (`--search "<text>"` narrows it to one search, `--all` clears the cortex's tags).

**`think about "<search text>"` brings tagged memories back without a search.** It embeds the search text, finds past searches close to it (similarity 0.75 or more), and returns the memories those searches tagged: at most five, the ones tagged by more similar searches first, newer first between equals. It never searches the memories themselves, so a memory nobody tagged is not returned; `think recall` is always the full search. Both numbers are settings (`think config set about.limit <1-50>`, `think config set about.threshold <n>`) and flags. Its output carries no ids, so what it returns cannot be tagged. With nothing to return it prints nothing.

**Tags never leave the machine.** They live in the cortex's local index, are never synced, and survive `think reindex --force`. Each person's tags reflect their own work, and if they go wrong you can clear them (`think untag --all`) and start again from the memories, which tags never change. `think forget` deletes a memory's tags with it.

**By default the hook runs `think about`, not recall.** With `think hook install`, every prompt in Claude Code looks up the searches the agent has already run in that session and injects the memories tagged under similar ones: up to five, without ids, and never one the session has already seen. Before the agent's first recall there is nothing to look up, so the hook stays silent, apart from one line, once per session, saying no recall has run yet (only on a message of 20 characters or more). When Claude Code compacts the session's context, the seen-list resets, since the agent has lost what it had. If the daemon is not running the hook returns at once with nothing. In this mode the message you type is not used as a search. `think config set hook.mode prompt` makes the hook search with your message instead and inject the memories that score at least `hook.minScore` ([tuning](https://github.com/OpenThinkAi/think-cli/blob/main/docs/tuning-tags.md#what-can-be-changed)). The hook is optional: without it, recall and tag work from the instruction block alone.

**The MCP server** (`think mcp install`) offers the same things as tools: `think_recall`, `think_tag`, `think_about` and `think_sync`.

A table that starts empty returns nothing, so 4.0 comes with a one-off way to tag existing memories from past Claude Code sessions: [docs/backfill-tagging.md](https://github.com/OpenThinkAi/think-cli/blob/main/docs/backfill-tagging.md).

## Cortex — where your AI's memory lives

A cortex is one memory workspace: a local SQLite index holding memories, events and sync state (and, on this machine only, tags), plus a backend that propagates entries to the other machines reading the same cortex.

```bash
# A synced folder
think cortex setup --fs ~/Dropbox/think-cortex

# A git remote
think cortex setup git@github.com:you/cortex.git

# Neither — offline only, nothing ever leaves the machine
think cortex setup

think cortex create personal
think cortex switch personal
```

The two backends are peers. Pick on how you want entries to travel, not on which is newer:

|  | `--fs <path>` | `<git-remote>` |
| --- | --- | --- |
| Entries travel via | whatever already syncs the folder — iCloud Drive, Dropbox, Google Drive, Syncthing, a network share | the daemon's push-debounce and pull loops (`git push` / `git fetch`) |
| You need | a folder that syncs | a git remote you can push to |
| Suits | machines you own, no account, no server | machines you own **and** a cortex shared with other people |
| Setup | `think cortex setup --fs ~/Dropbox/think-cortex` | `think cortex setup git@github.com:you/cortex.git` |

Either way, all reads and writes hit local SQLite first; the backend is the propagation layer, never a lookup path. No server, no relay.

```bash
think cortex push      # write local entries out to the backend
think cortex pull      # ingest entries from the backend
think cortex sync      # pull + push
think cortex status    # show sync state
```

Day to day you don't run these — the daemon pushes on a 500ms debounce after each write and pulls on its own poll loop.

### Sharing a cortex with a team

Supported, over the git backend — it's what the daemon's push-debouncer, pull loop and plumbing writer were built for, and what think's own maintainers run on every machine. Everyone points `think cortex setup <the same git remote>` at one repo and switches to the same cortex name. Each cortex is one orphan branch in that repo; every machine's daemon pushes its own entries onto the branch and pulls everyone else's. Entry ids are content-derived and the branch carries a union-merge attribute, so two people writing at the same moment converge with nothing to resolve by hand.

`think pull <cortex>` prints what another cortex has already synced into your local store, without switching to it.

#### Teammates on older versions

A team does not have to upgrade together. A 4.0 machine writes memories of the same shape as before, and reads what a 3.x machine writes:

- A rewrite a 3.x machine's compaction produces arrives as one more memory, next to the original it was made from. Recall returns both.
- A retro written on 3.x is stored as a memory. A `think retro` written on 4.0 reaches a 3.x machine as a memory too, so that machine's recall finds it but its retro-only views do not.
- By default a 3.x machine compacts other people's entries as well as its own, so near-duplicate pairs keep arriving until that machine upgrades.

Tags are not shared, so nothing about tagging depends on what teammates run.

#### Team settings

A shared cortex can carry one settings document, so a team does not need its own install script to keep machines alike. It can set which of each machine's own LLM providers runs which operation, a minimum think version, and an optional addendum of agent guidance.

```bash
think team init team.json && think team publish team.json   # whoever maintains it
think team show                                             # on each machine: read it
think team trust                                            # then apply it there
```

Nothing is applied on a machine until it runs `think team trust`; `think team decline` says no and stops think mentioning the document until it changes. After trusting, changes arrive on `think update` and daemon start. Local config overrides the document key for key, and the document can never carry a credential, an endpoint or LLM consent. The addendum has a second gate: `think team addendum accept --hash <sha256>` pins its exact text by its full SHA-256, and a changed addendum waits for a new acceptance. Anyone who can write to the cortex can publish the document; there is no separate owner role. Carried by the git and fs backends, not by the hub backend. Reference: [docs/team-settings.md](https://github.com/OpenThinkAi/think-cli/blob/main/docs/team-settings.md).

> **A note on terminology.** Some CLI output (`Created cortex: foo (local + remote)`, `think cortex list`) uses "remote" as a generic label for whichever backend you configured. With `--fs` the "remote" is your folder; with a git URL it's the git remote.

### Privacy

```bash
think pause    # think sync and think event silently skip until resumed
think resume
```

To take something back after it was written:

```bash
think delete --id <id>   # soft delete: hidden on every peer, text kept
think forget <id>        # erase: text and embedding removed on every up-to-date peer and hub
```

To take back many entries at once, select them instead of naming them. A bulk delete only ever selects live memories, never events:

```bash
think delete --author proxy --source github: --until 2026-10-31 --dry-run   # counts by author and month, a sample, no change
think delete --author proxy --source github: --until 2026-10-31             # the same preview, then asks before hiding anything
think delete --batches                                                      # the bulk deletes this machine knows
think delete --restore del-20261130-3f9a2c1b                                # undo one, on every peer
```

`--author`, `--since`, `--until` and `--source` (a prefix of an entry's source id, such as `github:` for what `think serve` wrote from GitHub) combine with each other and with `--match`. Without a terminal the run needs `--yes`. One run hides at most 10,000 entries, oldest first, and goes to the cortex as one batch: one small line per 500 entries, not a copy of each entry. `--restore` brings a batch back everywhere, except entries since erased with `think forget`. Peers on think 3.9.0 or earlier do not apply a batch or a restore until they upgrade and run `think reindex`, and a cortex synced through the hub or a folder does not carry soft deletes of either kind. Details: [Bulk soft deletes](https://github.com/OpenThinkAi/think-cli/blob/main/docs/cortex-sync-protocol.md#bulk-soft-deletes).

`think forget` sends a tombstone that carries only the entry's ids; peers remove their copy when they pull it. It does not rewrite git history: the original line stays in the cortex's git repo, its remote and clones, and in fs-sync folders until you rewrite them by hand. Details: [Forgetting a memory](https://github.com/OpenThinkAi/think-cli/blob/main/docs/cortex-sync-protocol.md#forgetting-a-memory).

## Instruction blocks for your agents

`think init` writes a managed block into `CLAUDE.md` (and `AGENTS.md` if present) that tells agents to run `think recall` at the start of a session and before anything significant, to run `think tag` with the search text and the ids of the few recalled memories that had real value (not all of them), and to write down with `think event` the few things that would still matter months from now. It tells them not to record commits, deploys or progress.

```bash
think init                                 # memory block in ~/CLAUDE.md
think init --minimal                       # narrower: write only when you ask to remember something
think init --list                          # every file that currently has a managed block
think init --yes --recall cli              # no hook, no MCP server: agents run `think recall`
```

There is one template. think records every file it wrote a block into, so `think update` can refresh all of them and `think doctor` can enumerate them.

Retros were retired in 4.0, and the block no longer mentions them. `think retro "<text>"` is kept so instructions already in repos keep working: it writes an ordinary memory, text exactly as written, with the topic `repo:<context>` for the git repo it runs in (or `--context <name>`). `think init --retro` writes nothing and says so, and `think update` removes the retro block earlier versions wrote into a repo's `CLAUDE.md` or `AGENTS.md`, leaving the text around it as it was. See [docs/retro-locality.md](https://github.com/OpenThinkAi/think-cli/blob/main/docs/retro-locality.md).

The block opens with one paragraph on recall. Every version of it says to run `think recall "<topic>"` at the start of a session and before anything significant; what it adds matches the machine:

| What is registered | What the paragraph adds |
|---|---|
| hook and MCP server | the hook adds memories tagged under searches already run, and does not replace recall; the `think_recall` tool searches too |
| hook only | the hook adds memories tagged under searches already run, and does not replace recall |
| MCP server only | nothing is injected; the `think_recall` tool searches too |
| neither | nothing is injected |

"Registered" is decided per block. A hook or MCP server counts for a block when it is in the global Claude Code files (`~/.claude/settings.json`, `~/.claude.json`) or in the project files beside that block: `.claude/settings.local.json` (what `think hook install --project` writes), `.claude/settings.json`, and `.mcp.json` (what `think mcp install --project` writes). So a repo with a project-scoped hook gets the hook paragraph while another repo on the same machine does not. A think entry counts even if it points at another build; `think doctor` reports that separately.

To choose instead of following what is registered, pass `--recall hook`, `--recall mcp` or `--recall cli`. The choice is saved as `recall.mode` in `~/.config/think/config.json`, applies to every registered block, and wins over what is registered: `--recall cli` writes the shell paragraph even with a hook registered (that hook still injects until you run `think hook uninstall`, and `think doctor` says so). `--recall auto` clears the choice. In `cli` mode `think doctor` does not ask for the hook or the MCP server.

`think update` keeps the mode. When a refresh changes the recall paragraph, for example because the hook was uninstalled since the block was written, it prints what the paragraph changed from and to, and why. It reports the block's text only: it cannot tell whether a registered hook is working.

A team can add its own guidance beside the block without a wrapper script: see [Team settings](#team-settings). `think doctor` reports think guidance that sits outside the managed markers, since it can contradict the block; `think doctor --ack foreign-guidance` accepts guidance you wrote on purpose until it changes.

## Choosing which model runs what

think's LLM work is provider-agnostic. Each operation can be pointed at Anthropic,
at an on-device model, or at any API speaking the OpenAI `/chat/completions`
shape (OpenAI, DeepSeek, OpenRouter, vLLM, LM Studio, oMLX/Qwen).

With no configuration, everything runs on Anthropic.

```jsonc
// ~/.config/think/config.json — nested under "cortex": { "llm": { ... } }
"llm": {
  "providers": {
    "qwen":     { "kind": "openai", "endpoint": "http://127.0.0.1:8000/v1",
                  "model": "Qwen3.8-27B-MLX-4bit", "disableThinking": true },
    "deepseek": { "kind": "openai", "endpoint": "https://api.deepseek.com/v1",
                  "model": "deepseek-chat", "apiKeyEnv": "DEEPSEEK_API_KEY" },
    "claude":   { "kind": "anthropic" }
  },
  "default": "claude",
  "operations": { "long-term": "qwen", "terminal-event": "qwen", "summary": "deepseek" },
  "fallback": "claude"
}
```

An `anthropic` provider's `model` is the model every operation routed to it calls,
whether it is routed there by name, by `default` or as the `fallback`. Leave `model`
out and each operation uses its own built-in model: `claude-haiku-4-5` for
`summary` and `dashboard`,
`claude-sonnet-4-6` for `terminal-event` and `long-term`. `think doctor` prints the
model each operation will call. Any model id works, including one released after your
think: there is no list of supported models. Every model starts on the same request, and think
drops an optional setting a model refuses and tries again; `think doctor` shows the form
each model ended up on. The dashboard's ask box is the exception: it does not
go through a provider and uses `dashboard.ask.model`, or `claude-haiku-4-5`.

Operations you can assign: `terminal-event`, `summary`,
`dashboard`, `long-term`. Anything unassigned uses `default`. The names
`curation`, `event-detection` and `episode` are still accepted so an older
config doesn't error, but they route nothing — the work behind them was
removed in 3.0. `compaction`, `supersession` and `retro-dedupe` route
nothing since 4.0 (writing a memory, an event or a retro calls no model, and
nothing curates retros): an entry for any of them is accepted with a one-line note that it was retired, instead of the
unknown-operation warning.

**Moving everything to one model** is just `default` — you don't have to
enumerate operations at all:

```jsonc
"llm": {
  "providers": {
    "qwen": { "kind": "openai", "endpoint": "http://127.0.0.1:8000/v1",
              "model": "<the id your server was started with>",
              "ctxBudget": 40000, "timeoutMs": 1800000,
              "disableThinking": true }
  },
  "default": "qwen"
}
```

With no `fallback` and a loopback endpoint, think stops contacting Anthropic
entirely (bar the dashboard's `ask`) and needs no LLM consent, because nothing
leaves the machine. Read the structured-output note below before doing this —
some operations are pickier than the rest.

The `model` must match the id your server was launched with. `mlx_lm.server`
loads whatever id a request names, so a mismatch silently unloads the running
model and loads another — killing any generation in flight.

`dashboard` here means the **status digest** — the panel summaries `think
dashboard` renders. The dashboard's interactive **`ask`** is a different thing
and is *not* assignable: it is agentic, running a multi-turn loop over MCP
tools, so it stays on the Claude Agent SDK. There is no operation name for it,
and adding one has no effect.

**A `cortex.local` block routes nothing now.** `cortex.local` and
`cortex.llmProvider` (and `THINK_LOCAL_*`) only ever routed the operations 3.0
removed, so an install carrying them runs everything on `default`. To put your
own model back in the path, name the operations you want under `cortex.llm`;
nothing is routed implicitly.

**Consent follows the data, not the vendor.** A provider that sends cortex
content off this machine requires `THINK_LLM_CONSENT=1` — Anthropic, OpenAI and
DeepSeek alike. A provider on loopback does not, because nothing leaves. Egress
is inferred from the endpoint (`localhost`/`127.0.0.1`/`::1` are on-machine,
everything else is not, an unparseable endpoint fails closed); declare
`"offMachine": false` to trust a host on your own network.

**Sizing a local model.** `ctxBudget` (default 28,000 tokens) is the prompt
ceiling — over it, think uses `fallback`, or skips if none is set. `timeoutMs`
(default 900,000) is the request deadline: a large model doing a 30k-token
prefill plus generation can run for minutes, and the failure is reported as a
timeout naming the setting, not as an unreachable server.

Prompt size is estimated at ~3.5 characters per token, deliberately erring high
— this gate decides what is allowed to run, so under-counting is the dangerous
direction. If you sized a `ctxBudget` against the older, looser 4.0 estimate
(pre-2.6.0), the same prompt now measures larger and may start using `fallback`
or being skipped; raise `ctxBudget` to your model's real context window. When
the fallback cannot take the task either, the work is left pending rather than
retried elsewhere.

**Structured output — check this before routing everything.** Operations fall
into two tiers:

| Tier | Operations | Behaviour |
| --- | --- | --- |
| Schema-assisted | `terminal-event` | Advisory on Anthropic (prompts are tuned to emit JSON unaided), enforced elsewhere. |
| Prose | `summary`, `dashboard`, `long-term` | No schema; output is prose or parsed leniently. |

Not every OpenAI-compatible server implements `response_format`. Notably
`mlx_lm.server` **accepts the field and ignores it** — no error, it simply
returns whatever the model felt like. LM Studio and vLLM do honour it.

On a server that ignores it, only the prompt holds the shape. For the prose tier
that is fine. For the schema-assisted tier, expect parse failures from a small
model. Either keep those operations on a provider that enforces schemas, or
verify yours does:

```bash
curl -s $ENDPOINT/chat/completions -H 'content-type: application/json' -d '{
  "model":"<your-model>","max_tokens":100,
  "messages":[{"role":"user","content":"Return the topics for: fixed a bug."}],
  "response_format":{"type":"json_schema","json_schema":{"name":"t","strict":true,
    "schema":{"type":"object","properties":{"topics":{"type":"array",
    "items":{"type":"string"}}},"required":["topics"],
    "additionalProperties":false}}}}'
```

JSON back means the server enforces schemas. Prose back means it doesn't.

## Data

- **Cortex index:** `~/.think/index/<cortex>.db` — memories, events, long-term events and sync state, plus the vector index, in one SQLite file per cortex. The same file holds the cortex's tags, which exist only here: they are not in the canonical store and are never synced.
- **Canonical store:** `~/.think/repo/` — the git-backed log the index is rebuilt from (`think reindex`).
- **Daemon:** `~/.think/daemon.sock`, `~/.think/daemon.pid`.
- **Config:** `~/.config/think/config.json` (under a custom `THINK_HOME`, `<THINK_HOME>/config/config.json`).
- **Entries with no cortex configured:** `~/.local/share/think/think.db`.

Override the data directory with `$THINK_HOME`.

## Upgrading to 4.0

4.0 removes compaction and hiding, and retires retros. Tags take their place. It is a major version because it removes documented commands and changes what recall returns.

`think update` installs `@openthink/think@latest` and crosses majors. While 4.0 is in release candidates, install one by hand with `npm install -g @openthink/think@rc`. A machine on a release candidate (for example `4.0.0-rc.1`) then follows that channel: `think update` installs the next candidate when it is the newest version, and the full release once one is published. A machine on a full release is never moved onto a release candidate. After installing, `think update` checks that the new version and the `think` command are in place; if not, it prints the command that recovers and exits non-zero.

### What changes without being asked

Nothing here needs a decision from you, and no memory is deleted.

- **Every hide is reverted.** The first time 4.0 opens a cortex's index, memories that 3.x marked as replaced are visible again, and hide proposals held for review are discarded. Entries hidden for more than 14 days had lost their embeddings; the daemon embeds them again in the background after it starts.
- **Stored retros become memories.** Content and topics are untouched.
- **Recall returns more.** An original and the rewrite a compaction made from it both come back, as do entries that were hidden. Compacted entries written by earlier versions stay as ordinary memories.
- **Instruction blocks are rewritten.** `think update` refreshes every managed block to the recall-and-tag text and removes the retro block from repos.
- **The hook changes job.** It injects memories tagged under the session's searches where it used to run recall on your message. Run `think hook install` once more so the hook is also registered for the after-compaction event; `think doctor` warns until you do.
- **Nothing calls a model when you write.** `think sync`, `think event` and `think retro` store and embed locally. Summaries, the dashboard and the long-term digest are the LLM work that remains.

### Removed in 4.0, and what to use instead

Each removed command exits non-zero with one line saying it was removed.

| Removed | Use instead |
| --- | --- |
| `think compaction` (incl. `retry`, `backfill`) | nothing: no memory is compacted. `think tag` and `think about` do the job of bringing the right memories back. |
| `think supersession` | nothing: no memory is hidden, so there is nothing to list or revert. |
| `think expand` and the `think_expand` MCP tool | `think recall` |
| `think brief` | `think recall "<repo> <topic>"`, or `think about "<topic>"` |
| `think retro-usage` | nothing: recall keeps no retro statistics. |
| `think curate-retros` | nothing: retros are ordinary memories, and nothing merges, promotes or relegates them. |
| `think retro-migrate` | nothing: there are no retros to move. |
| `think init --retro` | `think init`; the flag prints a note and writes nothing. |
| `think recall --include-superseded` | `think recall`; the flag is accepted and does nothing. |

### Breaking for scripts

- `think recall --json` prints one object, `{"search": "...", "results": [...]}`, where it printed a bare list. Read `results`.
- `think recall`'s text output gains a first line (`search: "..."`) and a short id on each entry line. `--full` only lifts the 200-character truncation now.
- `think recall --kind retro` prints a note and searches memories; add `--topic repo:<context>` for one repo.
- The `think_recall` MCP tool answers in the same form as `think recall` for agents, with ids, where it returned a bulleted list.
- `think team show --json` no longer has `compaction` under `settings`; retired keys are listed under `retired`.
- The daemon's `status` no longer reports the compaction queue.

### Retired settings

A retired setting is accepted, never refused: `config.json` loads, `think config set` writes it and exits 0, and a team document that sets one still applies. think prints one line saying the key was retired in 4.0.

- every key under `compaction` (`enabled`, `supersedes`, `startupBackfill`, `designated` and the rest)
- `cortex.pruneSupersededGraceDays`
- `cortex.retroMinLength`, `cortex.retroNearDupThreshold`
- `cortex.curationIntervalHours`, `cortex.retroRelegateAfterRuns`, `cortex.retroValueSignal`
- `recall.qualityBoost`, `recall.qualityPenalty`
- the model-routing operations `compaction`, `supersession` and `retro-dedupe`

## Upgrading to 3.0

`think update` crosses majors, so a machine on 2.x reaches the current version with no extra step. This section lists what 3.0 removed.

### Removed in 3.0, and what to use instead

Each removed flag or command exits non-zero with a one-line pointer to its replacement rather than being quietly ignored or reported as a generic unknown command.

| Removed | Use instead |
| --- | --- |
| `think sync -d` / `--decision` | `think event "Decided …"` |
| `think sync --context` | `think event` |
| `think sync -e` / `--episode` | `think event` |
| `think log` | `think sync` |
| `think curate` (incl. `--episode`, `--consolidate`) | nothing — the tier it curated is gone. |
| `think monitor` | `think recall` / `think memory` |
| `think curator edit` / `show` | nothing — there is no curator prompt to guide. |
| `think migrate-data` | `think doctor` reports anything still to migrate; `--fix` migrates it. |
| `think cortex auto-curate` / `auto-sync` | nothing — the daemon syncs on its own. |
| `think recall`'s legacy-table flag | `think recall` (it searches everything) |
| `think subscribe poll`'s legacy-table flag | `think pull <team-cortex>` |
| `think init --block-version` | `think init` — there is one template now. |

Nine `cortex.*` config keys that only the removed write tier read are now inert. think prints one advisory line naming the ones it finds and leaves your config file alone.

**Still registered, but no longer ingesting anything:** `think subscribe poll` is a no-op, and `think subscribe install-agent` schedules it. Neither errors, so a cron job or agent hook calling them will look healthy while doing nothing — drop them. Team memory arrives over a shared cortex now; see [Sharing a cortex with a team](#sharing-a-cortex-with-a-team).

### What self-heal does on first start

No prompt, no flag. On the first 3.0 daemon start think:

- **Reaps the retired LaunchAgents** — unloads and deletes every `ai.openthink.curate.*` and `ai.openthink.sync.*` job, matched by label across every `THINK_HOME` on the machine, not just the current one.
- **Migrates stranded rows** — entries the pre-daemon write path left in a table nothing reads are re-submitted through the normal write path, as events if they carried a decision and memories otherwise, with their original timestamps preserved. On a shared cortex, expect a one-time burst of backdated entries on the branch when each teammate upgrades.
- **Refreshes managed blocks** — `think update` rewrites every `CLAUDE.md` / `AGENTS.md` block think has a record of, so agents stop being taught commands that no longer exist.

The next interactive `think` command prints a one-time summary of what was healed.

### `think doctor` for everything else

```bash
think doctor           # report
think doctor --fix     # apply the safe repairs, then re-run the checks
think doctor --json    # one JSON document on stdout, each check with a stable id
think doctor --ack foreign-guidance   # accept hand-written think guidance as intentional
```

Checks: stale LaunchAgents · managed blocks out of date · rows still waiting to be migrated · `~/.think/repo` index stale against HEAD · daemon running a different build than the one installed · configured LLM providers reachable · Claude Code hook and MCP server registered and pointing at the installed build · more than one `THINK_HOME` present · a cortex branch carrying a bad salvage commit · retired vocabulary in instruction files think does not manage · the cortex's [team settings](https://github.com/OpenThinkAi/think-cli/blob/main/docs/team-settings.md): whether this machine applies them, and where each setting comes from · think guidance in `CLAUDE.md` / `AGENTS.md` outside the managed markers.

Every repair `--fix` applies is a function self-heal already calls, and none of them edits outside a managed marker pair. The vocabulary and guidance checks never edit anything — they report file:line and leave the wording to you. `--fix` never trusts a team settings document or accepts a team addendum; those stay explicit commands. Exit code is 0 when nothing failed; a warning does not fail the exit code, so a setup script can gate on it.

## All commands

<!-- commands:begin (generated by npm run gen:commands — do not edit) -->
| Command | Args | Description |
| --- | --- | --- |
| `think sync` | `<message>` | Record a memory entry to the active cortex (or local think.db) |
| `think list` |  | List entries with optional filters |
| `think summary` |  | Generate a summary of entries (AI-powered or raw) |
| `think delete` |  | Soft-delete entries (hidden on every peer; `think forget` erases) |
| `think forget` | `<id>` | Erase a memory here, on every peer and on the hub (git history keeps it) |
| `think export` |  | Export entries as a sync bundle (file-based sync) |
| `think import` | `<file>` | Import a sync bundle from another device |
| `think init` |  | Set up CLAUDE.md (and AGENTS.md) for auto-logging |
| `think audit` |  | Show sync audit log — what data was sent or received |
| `think audit prune` |  | Drop audit entries older than the given date (--before <iso-date>) |
| `think cortex` |  | Manage cortexes (team memory workspaces) |
| `think cortex setup` | `[repo]` | Configure a sync backend for cortex storage (git or local-fs) |
| `think cortex create` | `<name>` | Create a new cortex |
| `think cortex list` |  | Show all cortexes |
| `think cortex switch` | `<name>` | Set the active cortex |
| `think cortex current` |  | Show the active cortex |
| `think cortex push` |  | Push local memories to remote |
| `think cortex pull` |  | Pull remote memories to local |
| `think cortex sync` |  | Sync memories with remote (pull + push) |
| `think cortex status` |  | Show sync status for the active cortex |
| `think cortex migrate` |  | Migrate cortex storage from git to a local folder |
| `think cortex migrate-layout` | `[cortex]` | One-time: nest cortex files under <branch>/ for every branch |
| `think recall` | `<query>` | Search memories and events |
| `think tag` | `<search-text> <ids...>` | Record which recalled memories had real value, under the search that found them |
| `think untag` | `[ids...]` | Remove tags from memories, or every tag in the cortex |
| `think about` | `<search-text>` | Return the memories tagged under searches similar to this one |
| `think memory` |  | Show current memories from local store |
| `think memory add` | `<message>` | Add a memory directly, bypassing curation |
| `think pull` | `<cortex>` | Read another cortex's memories from local store |
| `think pause` |  | Pause event creation — think sync will silently skip until resumed |
| `think resume` |  | Resume event creation after a pause |
| `think config` |  | View or update think configuration |
| `think config show` |  | Print current configuration |
| `think config get` | `<key>` | Read a configuration value |
| `think config set` | `<key> <value>` | Set a configuration value |
| `think update` |  | Update think to the latest version (restarts the daemon if needed) |
| `think migrate-engrams` |  | Re-submit entries stranded in the legacy pre-daemon table |
| `think long-term` |  | Manage long-term memory events (durable decisions, transitions, milestones) |
| `think long-term backfill` |  | One-time extraction of long-term events from historical memories |
| `think long-term list` |  | List long-term events chronologically |
| `think long-term record` |  | Manually record a long-term event (interactive) |
| `think serve` |  | Boot the open-think proxy server (env-driven; see `docs/serve.md`) |
| `think serve status` |  | Print the persisted proxy state without starting the server |
| `think serve subscribe` | `<kind> <pattern>` | Add a connector subscription to the running proxy |
| `think serve set` | `<kind> <pattern>` | Change a subscription's event kinds and curation mode in place |
| `think serve unsubscribe` | `<kind> <pattern>` | Remove a subscription from the running proxy |
| `think serve purge` |  | Delete proxy event rows (and their payloads) ingested before a date |
| `think serve creds` |  | Manage encrypted source credentials stored in the proxy vault. |
| `think serve creds add` | `<kind> <pattern>` | Store or replace a credential for a proxy subscription |
| `think subscribe` |  | Subscribe to external event sources via the open-think proxy |
| `think subscribe configure` |  | Set the proxy URL and bearer token used by other subscribe commands |
| `think subscribe add` | `<kind> <pattern>` | Create a subscription on the proxy (e.g. `think subscribe add github org/repo`) |
| `think subscribe list` |  | List subscriptions registered on the proxy |
| `think subscribe set` | `<id>` | Change a subscription's event kinds and curation mode in place |
| `think subscribe remove` | `<id>` | Delete a subscription on the proxy (cascades to events/credential) |
| `think subscribe set-credential` | `<id>` | Store an encrypted credential for a subscription (stdin preferred) |
| `think subscribe poll` |  | [DEPRECATED] No-op — use `think pull <team-cortex>` instead |
| `think subscribe install-agent` |  | Install a LaunchAgent that polls on session load + on a timer |
| `think subscribe disable` |  | Remove the auto-subscribe LaunchAgent for this workspace |
| `think subscribe status` |  | Show auto-subscribe scheduler status |
| `think subscribe show` |  | Show the configured proxy URL (token is redacted) |
| `think subscribe redact-set` | `<id> [paths...]` | Set per-subscription redact selectors on the proxy (e.g. `$.user.email`) |
| `think retro` | `<content>` | Write a memory tagged with the repo you are in |
| `think event` | `<message>` | Record something worth remembering (a decision, lesson, turning point) |
| `think daemon` |  | Manage the think resident daemon process |
| `think daemon start` |  | Start the think daemon in the background (no-op if already running) |
| `think daemon stop` |  | Send the shutdown RPC to the daemon and wait up to 5s for it to exit. |
| `think daemon status` |  | Print the daemon's running state, pid, socket path, and version |
| `think reindex` | `[cortex]` | Rebuild the search index for one or all cortexes from the raw log |
| `think past-recalls` |  | List past recalls from Claude Code transcripts, one JSON object per line |
| `think hook` |  | Manage Claude Code hook integration for think. |
| `think hook install` |  | Register the think hook in Claude Code (each prompt, and after a compaction). |
| `think hook uninstall` |  | Remove both think hook registrations from Claude Code settings. |
| `think mcp` |  | Manage the think MCP server (start in stdio mode, or install/uninstall). |
| `think mcp install` |  | Register the think MCP server in Claude Code MCP config. |
| `think mcp uninstall` |  | Remove the think MCP server from Claude Code MCP config. |
| `think dashboard` |  | Open a status dashboard (today's work) with an AI prompt box |
| `think doctor` |  | Report this machine's think install health, and repair what is safe |
| `think team` |  | Team settings carried in the cortex, applied per machine on opt-in |
| `think team init` | `[file]` | Write a starter team settings document to a local file |
| `think team validate` | `<file>` | Check a team settings document before publishing it |
| `think team publish` | `<file>` | Store a team settings document in the active cortex |
| `think team show` |  | Show the cortex team settings and what applies on this machine |
| `think team trust` |  | Apply the active cortex team settings on this machine |
| `think team untrust` |  | Stop applying the active cortex team settings on this machine |
| `think team decline` |  | Do not apply the cortex team settings here, and stop mentioning them |
| `think team apply` |  | Re-read the cortex team settings and apply them now |
| `think team addendum` |  | Team-supplied agent guidance: view it, accept it or remove it |
| `think team addendum show` |  | Show the team addendum and whether this machine accepted it |
| `think team addendum accept` |  | Accept the team addendum shown by `think team addendum show` |
| `think team addendum remove` |  | Remove the team addendum from this machine |
<!-- commands:end -->

## `think serve` — proxy for external event sources

`think serve` boots an HTTP backend that connects to GitHub, Linear, etc. and
fans their events into per-subscription queues. It is entirely optional — local
writing and recall work without it, and team memory now flows over a shared
cortex (see [Sharing a cortex with a team](#sharing-a-cortex-with-a-team))
rather than through the proxy. `think subscribe poll` is a deprecated no-op;
pull the team cortex instead.

```sh
# On the host (Railway, your homelab, wherever)
THINK_TOKEN=$(openssl rand -hex 32) \
THINK_VAULT_KEY=$(openssl rand -base64 32) \
NODE_ENV=production \
PORT=4823 \
  npx @openthink/think serve

# On your laptop — token is read from stdin, never the command line
echo "$THINK_TOKEN" | think subscribe configure --proxy https://my-proxy.example.com
think subscribe add github owner/repo --accept-data-flow   # also: linear, meeting, notion, slack

# Optional: keep a GitHub feed short. Ingest merged PRs only, one line each.
think subscribe add github owner/repo --event-kinds pull_request.merged --curation brief --accept-data-flow
think subscribe set <id> --curation brief     # change an existing subscription in place
```

Full endpoint reference, threat model, and operator runbook live at
[`packages/cli/docs/serve.md`](https://github.com/OpenThinkAi/think-cli/blob/main/packages/cli/docs/serve.md) and
[`packages/cli/SECURITY-serve.md`](https://github.com/OpenThinkAi/think-cli/blob/main/packages/cli/SECURITY-serve.md).

### Operator runbook — push-debouncer recovery

The proxy daemon runs a push-debouncer that periodically commits curated memory
and pushes it to the shared cortex branch on origin. If the proxy's local cortex
clone falls significantly behind origin (e.g. after a slow restart while another
writer advanced origin), the daemon will automatically self-heal: it detects the
`behind` count, fetches origin, hard-resets the local branch to the fresh remote
tip, re-appends any pending outbox entries, and pushes. This should require no
operator intervention for any gap size.

**Observing push health.** The `/v1/health` endpoint and each tick's report include
a `push_debouncer` block:

```json
{
  "status": "ok",
  "push_debouncer": {
    "failures_nff": 0,
    "successes": 42,
    "last_failure_at": null
  }
}
```

A rising `failures_nff` counter means the proxy is curating but curated entries
are not reaching origin. Check `daemon.log` for `[push-debouncer]` lines and
inspect `git status -sb` in the proxy's cortex clone directory.

**Last-resort escape hatch.** If the proxy cannot self-heal (e.g. due to a
network partition or corrupted ref), you can restore propagation immediately with:

```sh
git -C <cortex-clone-path> reset --hard origin/<branch>
```

This discards any local-only commits. Curated entries that were pending in the
outbox (not yet pushed) will be re-appended on the next write cycle — no data is
permanently lost because the outbox rows are only deleted after a successful push.

**Configuring the large-behind threshold.** The daemon short-circuits to the
force-reset path when `behind >= cortex.largeBehindThreshold` (default 10).
To tune this add to your config:

```json
{ "cortex": { "largeBehindThreshold": 5 } }
```

> **Migrating from `open-think-server`?** The package was deprecated in
> v0.5.0 and the proxy now ships inside `@openthink/think`.
> - Replace `npx open-think-server` with `npx @openthink/think serve`.
> - All env vars carry over verbatim.
> - Default port changed from `3000` to `4823` (set `PORT=3000` to keep the old binding).
> - Dockerfile moved from `packages/server/Dockerfile` to the repo root.
>   Update any `dockerfile: packages/server/Dockerfile` line in your
>   compose file to `dockerfile: Dockerfile` (or drop it — that's the default).

> **Migrating from `open-think`?** The package was renamed to `@openthink/think`
> in v0.6.0. Same `think` binary, same data path, same flags — only the npm
> coordinate changed.
> - `npm uninstall -g open-think && npm install -g @openthink/think`.
> - The `THINK_DB_PATH` default is still `./open-think.sqlite`; existing serve
>   installs keep working without re-pointing.
> - The legacy `open-think` package on npm will be deprecated with a redirect
>   message in a follow-up release; until then, run the uninstall step above to
>   avoid two `think` binaries fighting on PATH.

## Security model

See [SECURITY.md](https://github.com/OpenThinkAi/think-cli/blob/main/SECURITY.md) for the full threat model and vulnerability disclosure process. A few points worth surfacing up-front:

- **Pulled entries from peers are untrusted content.** When you pull a cortex from another peer, the memories, events and long-term events that land in your local DB were written by them. We escape `<data>` delimiters when feeding them to your Claude agent, and pattern-match a short list of common injection phrasings, but this is opportunistic warning, not a security boundary. A malicious peer can trivially bypass it with paraphrase, translation, or novel phrasing. **Treat a cortex peer with the same trust level you'd give any other source of data your AI agent will read — do not add a cortex peer you don't trust.**
- **`cortex.repo` is security-sensitive configuration.** `think cortex setup` validates the URL shape on input, but if you edit `~/.config/think/config.json` by hand (or follow a tutorial that tells you to), a malformed URL can give an attacker code execution the next time you run a cortex-syncing command. Accepted prefixes: `https://` (preferred), `ssh://`, `git://`, `<user>@<host>:<path>` (ssh shortcut — any username and hostname, e.g. `git@github.com:org/repo.git` or `gitlab@self-hosted.example:group/repo.git`), and `http://` (permitted but not recommended — traffic is unencrypted).
- **Upgrade compatibility note.** Prior versions did not validate `cortex.repo` on read. If you configured a `file://` URL or a bare filesystem path for local testing, you'll see a clear error on the next cortex operation after upgrading — those forms are no longer accepted. Re-run `think cortex setup` with one of the supported transports, or edit `config.json` to remove the `repo` field for offline-only mode.
- **`THINK_NO_UPDATE_CHECK`** disables the once-per-24-hours `npm view @openthink/think` call that powers the update banner. Set to any of `1`, `true`, or `yes` (case-insensitive). Useful for air-gapped machines, privacy-sensitive environments, or CI where outbound network calls aren't desirable.

## Further reading

- [docs/architecture.md](https://github.com/OpenThinkAi/think-cli/blob/main/docs/architecture.md) — the five layers, the entry model, tags, write and read paths, daemon internals.
- [docs/backfill-tagging.md](https://github.com/OpenThinkAi/think-cli/blob/main/docs/backfill-tagging.md) — the one-off pass that tags existing memories from past Claude Code sessions: how an agent judges each past recall and writes backfilled tags.
- [docs/tuning-tags.md](https://github.com/OpenThinkAi/think-cli/blob/main/docs/tuning-tags.md) — how to measure whether tags are helping on a machine, and what can be changed.
- [docs/retro-locality.md](https://github.com/OpenThinkAi/think-cli/blob/main/docs/retro-locality.md) — what `think retro` writes now that retros are retired, and how the repo topic affects recall.
- [docs/cortex-sync-protocol.md](https://github.com/OpenThinkAi/think-cli/blob/main/docs/cortex-sync-protocol.md) — the authenticated push/pull wire format for a cortex hub.
- [docs/byo-hub-dogfood.md](https://github.com/OpenThinkAi/think-cli/blob/main/docs/byo-hub-dogfood.md) — running two peers against one self-hosted hub.
- [docs/history/](https://github.com/OpenThinkAi/think-cli/blob/main/docs/history/) — the two retro design documents, kept as history. Retros were retired in 4.0.
- [CONTRIBUTING.md](https://github.com/OpenThinkAi/think-cli/blob/main/CONTRIBUTING.md) · [SECURITY.md](https://github.com/OpenThinkAi/think-cli/blob/main/SECURITY.md) · [CHANGELOG.md](https://github.com/OpenThinkAi/think-cli/blob/main/CHANGELOG.md)

---

Built by [Saltline Digital](https://saltline.digital) — custom software and AI automation for small businesses.

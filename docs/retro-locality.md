# `think retro` and the repo topic

Retros were retired in think 4.0. A retro was a note of guidance about a codebase, kept apart from memories: stored exactly as written, checked for near-duplicates, curated on a schedule and shown at the start of a task. In 4.0 every memory is kept exactly as written and none is rewritten or hidden, so the separate kind, its curation and its commands were removed. The design documents for that machinery are in [`docs/history/`](history/).

What remains is small, and this page describes it.

## What `think retro` does

```bash
think retro "tests run after merge, before push"
think retro "strategy engine type contracts are undocumented" --context fx-tracker
```

`think retro "<text>"` writes an ordinary memory, the same way `think sync` does, and adds one topic to it: `repo:<context>`. It is kept so that instructions already written into repos keep working.

- **The text is stored exactly as written.** There is no length floor, no near-duplicate check and no model call.
- **The context is the git repo you run it in**: the base name of the repo's top-level directory, lower-cased. `--context <name>` sets it by hand. Outside a git repo the memory gets no repo topic and is still stored.
- **It is stored in your home cortex**: the active cortex, or the one named with `-C <name>`. `-C` chooses where the memory lives; `--context` says which repo it is about.
- **With the daemon down** it is written to the cortex's outbox and indexed at the next daemon start, like any other write.

`think init` no longer writes a retro block, and `think update` removes the one earlier versions wrote.

## Retros written before 4.0

The first time 4.0 opens a cortex's index, every stored retro becomes a memory. Its content and topics are untouched, nothing is synced, and nothing is asked of you. A retro that arrives later from a teammate on 3.x is stored as a memory when it is pulled.

## How the repo topic affects recall

Recall treats these memories like any other. Two things use the topic:

- **A boost for the repo you are in.** When `think recall` runs inside a git repo, entries with that repo's `repo:<context>` topic get a small additive boost (0.1 by default; set `recall.contextBoost` in `config.json`, `0` to turn it off). It is a boost and not a filter: memories about other repos still come back when they match. `--context <name>` names a different repo, and `--no-context` turns the boost off for one call.
- **A filter when you ask for one.** `think recall "<search text>" --topic repo:<context>` returns only entries with that topic.

`think recall --kind retro` prints a one-line note and searches memories.

Memories written with `think retro` can be tagged like any other: run `think tag` with the search text and the ids of the ones that had real value, and `think about` brings them back for similar searches.

## Removed with retros

| Removed | Use instead |
| --- | --- |
| `think brief` | `think recall "<repo> <topic>"`, or `think about "<topic>"` |
| `think curate-retros` and the daemon's scheduled retro curation | nothing: nothing merges, promotes or relegates memories. |
| `think retro-migrate` | nothing: there are no retros to move. |
| `think retro-usage` | nothing: recall keeps no retro statistics. |
| `think init --retro` | `think init`; the flag prints a note and writes nothing. |
| the retro write gate (`--force`, `cortex.retroMinLength`, `cortex.retroNearDupThreshold`) | nothing: every retro is stored. The flag and the settings are accepted and ignored. |
| the promotion boost and relegation penalty (`recall.qualityBoost`, `recall.qualityPenalty`) | nothing: recall ranks by similarity and relative recency. The settings are accepted and ignored. |

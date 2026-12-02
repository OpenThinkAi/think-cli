# Team settings

A cortex can carry one small settings document. Each machine that chooses to trust it takes the document's values as defaults: which of the machine's own LLM providers runs which operation, the startup-backfill mode, a minimum think version, and an optional addendum of agent guidance. It replaces a per-machine wrapper script that everyone has to re-run when the team changes its mind.

Nothing in the document is applied on a machine until that machine's user runs `think team trust`.

## Quick start

On one machine, by someone who can write to the cortex:

```bash
think team init team.json        # write a starter document
$EDITOR team.json
think team validate team.json    # check it; shows what it asks for
think team publish team.json     # store it in the active cortex
```

On every machine that should follow it:

```bash
think team show                  # read what the document asks for
think team trust                 # apply it here, now and after later changes
think team addendum show         # if it carries agent guidance: read it
think team addendum accept --hash <the full sha256 printed by show>
```

A machine that should not follow it runs `think team decline` instead.

After that, a change to the document reaches the machine on its next `think update` or daemon start. `think team apply` does it immediately.

## The document

JSON, at most 32 KiB.

```json
{
  "version": 1,
  "minimumThinkVersion": "3.5.0",
  "llm": {
    "default": { "kind": "anthropic", "model": "claude-sonnet-4-6" },
    "operations": {
      "summary": { "kind": "openai", "model": "qwen3" },
      "supersession": { "kind": "openai", "model": "qwen3" }
    },
    "fallback": "skip"
  },
  "compaction": { "startupBackfill": "own", "supersedes": "off" },
  "addendum": "Record decisions with `think event`.\n"
}
```

| Key | Value | Effect on a machine that trusts the document |
|---|---|---|
| `version` | `1` | Required. Any other value refuses the document. |
| `minimumThinkVersion` | a version, e.g. `"3.5.0"` | `think doctor` and `think update` warn when the installed think is older. Nothing is installed or blocked. |
| `llm.default` | a provider selector | Default for `cortex.llm.default`. |
| `llm.operations.<operation>` | a provider selector | Default for `cortex.llm.operations.<operation>`. Operation names are the ones in [Choosing which model runs what](../README.md#choosing-which-model-runs-what). |
| `llm.fallback` | `"skip"` or a provider selector | Default for `cortex.llm.fallback`. |
| `compaction.startupBackfill` | `"own"`, `"all"` or `"off"` | Default for `compaction.startupBackfill`, which no longer does anything: the daemon picks nothing up for compaction at start. Still accepted, so an existing document is not refused. |
| `compaction.supersedes` | `"apply"`, `"hold"` or `"off"` | Default for `compaction.supersedes`, which no longer does anything: think 4.0 removed compaction. Still accepted, so an existing document is not refused. |
| `addendum` | Markdown, at most 4,000 characters, no HTML comments | Agent guidance. Written to files only after per-machine acceptance; see [The addendum](#the-addendum). |

A **provider selector** is `{ "kind": "openai" | "anthropic", "model": "<model id>" }`. It does not define a provider. It picks one this machine already has in its own `cortex.llm.providers`: the one with that kind and model. `model` may be left out when the machine has exactly one provider of that kind.

### What the document cannot carry

- A key that is not in the table is ignored and reported by `think team validate`, `think team show` and `think doctor`.
- A key that names a credential, an endpoint, a command, a path or consent (`endpoint`, `baseUrl`, `apiKey`, `apiKeyEnv`, `headers`, `command`, `path`, `providers`, `llmConsent`, `offMachine` and similar), anywhere in the document, refuses the whole document.
- One invalid value refuses the whole document.

When a document that was applied earlier becomes invalid, the settings applied earlier stay in force and `think doctor` says the document is refused.

## Precedence

Local config wins, key for key.

| Key set locally | Team value for the same key |
|---|---|
| `cortex.llm.default` | not used |
| `cortex.llm.operations.<op>` | not used for that operation |
| `cortex.llm.fallback` | not used |
| `compaction.startupBackfill` | not used |
| `compaction.supersedes` | not used |

A team `llm.operations.<op>` does apply on a machine whose only local setting is `cortex.llm.default`, because it is the more specific key. To keep an operation where it is, set `cortex.llm.operations.<op>` locally. `THINK_LLM_PROVIDER` still overrides everything, as it does without team settings.

A team LLM default is not applied, and `think doctor` says why, when:

- the machine has no provider of that kind and model (define one locally; the document cannot);
- the machine has more than one provider of that kind and the selector names no model;
- the provider it resolves to sends content off the machine and the machine has not granted LLM consent (`THINK_LLM_CONSENT=1` or `cortex.llmConsent`). The document can never grant consent.

`think team show` and the `team-settings` check in `think doctor` name the source of each setting: `from team settings`, `local override`, or `not applied` with the reason.

## The addendum

The addendum is text from the cortex that ends up in `CLAUDE.md` / `AGENTS.md`, where agents treat it as instructions. It has its own gate on top of `think team trust`:

- `think team addendum show` prints the text and its full SHA-256.
- `think team addendum accept --hash <sha256>` accepts exactly that text. It takes the whole 64-character hash and compares it with the document as it is at that moment. A prefix is refused: whoever writes the document could prepare two texts with the same short prefix.
- A changed addendum is not applied. The version accepted earlier stays in place, and `think update` and `think doctor` say a new one is waiting.
- `think team addendum remove` removes it from this machine. Removing the addendum from the document, `think team untrust` or `think team decline` removes it too.

Accepted text is written in its own marker pair, directly after think's work-log block, in the files that carry that block and nowhere else:

```markdown
<!-- think:team-addendum:begin (team guidance from a cortex's team settings, accepted on this machine with `think team addendum accept` — do not edit between markers) -->
# Team guidance (cortex: engineering)

_Supplied by the team settings of the `engineering` cortex, not by think. sha256 3f1c0a9b2d4e…(64 characters). Remove with `think team addendum remove`._

Record decisions with `think event`.
<!-- think:team-addendum:end -->
```

Removing it restores the file to what it was before.

## Where the document lives

| Backend | Location | Carried? |
|---|---|---|
| git (`think cortex setup <remote>`) | `<cortex>/team.json` on the cortex's branch | Yes. Read from `origin/<cortex>` as last fetched; the daemon's pull loop keeps that current. |
| fs (`think cortex setup --fs <path>`) | `<path>/<cortex>/team.json` | Yes. Whatever syncs the folder carries the file. It must be a regular file; a symbolic link is refused. |
| hub (`cortex.hub`) | none | No. The hub protocol moves memory lines only. `think team publish` and `think team trust` say so. |

`think team publish` on a git-backed cortex commits the file on top of the remote tip and pushes it, without touching the local branch, index or working tree.

The document is outside the memory stream: it is not an entry, is not recalled, compacted or superseded, and does not appear in `think list`.

## A document this machine has not trusted

Not applying a team document is a choice, so think does not nag about it.

| State | `think update` and the daemon log | `think doctor` |
|---|---|---|
| Neither trusted nor declined | Mention the document once per version of it | States that it exists and is not applied; not a warning |
| Declined (`think team decline`) | Silent until the document changes, then one mention | States that it is declined |
| Trusted | Report what was applied, and real problems | Names each setting's source; warns on a refused document, a changed addendum, a think below the minimum, or a default that is not in force |

`think team trust` clears a decline, and `think team decline` withdraws trust. `think team show` and `think team apply` always say what state the machine is in.

## Who can change it

Anyone who can write to the cortex's storage: the git remote, or the shared folder. There is no separate owner role and think does not enforce one. Protect the document the way you protect the cortex: with the remote's own access controls or branch rules.

That is why applying is opt-in per machine and why the document is limited to the keys above. See [SECURITY.md](../SECURITY.md#team-settings-carried-in-the-cortex) for the threat model.

## When settings are applied

Applying takes a snapshot of the validated document and stores it under the think home (`team-state.json`). The router and the daemon read the snapshot. It is refreshed by:

- `think update` (through the newly installed build);
- daemon start;
- `think team apply`, `think team trust`, `think team untrust`, `think team decline`;
- `think doctor --fix`.

`think team untrust` and `think team decline` take effect immediately: the snapshot is ignored from that moment and cleared on the next apply.

Team settings follow the **active** cortex. A machine that switches its active cortex follows that cortex's document, if it trusts it.

## Commands

| Command | What it does |
|---|---|
| `think team init [file]` | Write a starter document to a local file (default `team.json`). |
| `think team validate <file>` | Check a document and list what it asks for. Exit 1 when it would be refused. |
| `think team publish <file>` | Validate, then store it as the active cortex's document. |
| `think team show [--json]` | The cortex's document, whether this machine trusts it, and each setting's source. |
| `think team trust` | Apply the document on this machine. Recorded in `cortex.team.trusted`. With no document yet, the machine applies one when it is published. |
| `think team untrust` | Stop applying it, and remove an accepted addendum. |
| `think team decline` | Do not apply it, and stop mentioning it until it changes. Recorded in `cortex.team.declined`. |
| `think team apply` | Fetch (git) and apply now. |
| `think team addendum show` | Print the addendum, its full SHA-256 and whether it is accepted. |
| `think team addendum accept --hash <sha256>` | Accept exactly that text. |
| `think team addendum remove` | Remove the accepted addendum from this machine. |

## Related: guidance think did not write

`think doctor` also has a `foreign-guidance` check. It reads the `CLAUDE.md` / `AGENTS.md` files think knows about (the ones with a managed block, their siblings, `~/.claude/CLAUDE.md` and the current directory's), ignores everything between think's own markers, and reports what remains that reads as think guidance: a heading that names think or one of its commands, a "Work Logging" / "Team Context" / "Context Recall" section that mentions a think command, or an instruction to run `think recall`. Such text can contradict the managed block. The check reports `file:line` and never edits.

Guidance you wrote on purpose can be accepted:

```bash
think doctor --ack foreign-guidance
```

That records, per file, a hash of the flagged lines (in `foreign-guidance-acks.json` under the think home). The check then passes for that file and warns again only if a flagged line changes or a new one appears. Moving the section does not undo it.

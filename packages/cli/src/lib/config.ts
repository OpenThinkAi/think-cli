import path from 'node:path';
import fs from 'node:fs';
import { v4 as uuidv4 } from 'uuid';
import { getThinkConfigDir } from './paths.js';
import { retiredSettingsInConfig, retiredSettingsNotes } from './retired-settings.js';

export interface FsBackendConfig {
  /**
   * Absolute path to the cortex root directory. Each cortex lives under
   * `<path>/<cortex>/` and stores per-peer JSONL buckets. Whatever sync
   * tool (iCloud, Drive, Syncthing, or none) governs the folder is opaque
   * to think — see `~/Ideas/think-cli-v2/01-local-fs-adapter.md`.
   */
  path: string;
}

/**
 * Hub (HTTP) sync backend — the authenticated cortex-sync client (AGT-573,
 * `sync/hub-adapter.ts`). Points think at a `think serve` instance running the
 * AGT-572 cortex-sync routes. This is BYO-hub / open-core: a static-token
 * client with NO paid logic. `token` is a static configured bearer token
 * (matching the hub's `THINK_TOKEN`) — it is read from config, never logged,
 * and never written to disk by any code path other than the user's own
 * `config.json`.
 */
export interface HubBackendConfig {
  /** Base URL of the hub (`think serve`), e.g. `https://hub.example.com`. */
  url: string;
  /** Static bearer token matching the hub's `THINK_TOKEN`. Never logged. */
  token: string;
  /**
   * Optional remote cortex-name override. When omitted the local cortex name
   * is used as the remote partition name (the common case).
   */
  cortex?: string;
}

export interface CortexConfig {
  /** Git remote URL. Optional — only used by the git sync backend. */
  repo?: string;
  /** Local-fs backend. Mutually exclusive with `repo`. */
  fs?: FsBackendConfig;
  /**
   * Hub (HTTP) backend — the authenticated cortex-sync client (AGT-573).
   * BYO-hub / open-core: a static-token push/pull client, no paid logic.
   */
  hub?: HubBackendConfig;
  active?: string;
  author: string;
  /**
   * @deprecated think-3 (AGT-1303): nothing reads this. It paced the removed
   * `think curate`. Declared so a config that still carries it type-checks and
   * round-trips through `saveConfig` untouched; `getConfig` prints a one-line
   * "no longer used" note instead of failing. See lib/retired-settings.ts.
   */
  curateEveryN?: number;
  /** @deprecated think-3 (AGT-1303): unread — see `curateEveryN`. */
  confirmBeforeCommit?: boolean;
  /** @deprecated think-3 (AGT-1303): unread — see `curateEveryN`. */
  selectivity?: 'low' | 'medium' | 'high';
  /** @deprecated think-3 (AGT-1303): unread — see `curateEveryN`. */
  granularity?: 'detailed' | 'summary';
  /** @deprecated think-3 (AGT-1303): unread — see `curateEveryN`. */
  maxMemoriesPerRun?: number;
  bucketSize?: number;
  onboardingDepth?: number;
  /**
   * @deprecated think-3 (AGT-1303): nothing reads this. It set the engram
   * tier's TTL. See `curateEveryN` for why it is still declared.
   */
  engramTTLDays?: number;
  /** @deprecated think-3 (AGT-1303): unread — see `curateEveryN`. */
  idleWindowMinutes?: number;
  /** @deprecated think-3 (AGT-1303): unread — see `curateEveryN`. */
  staleWindowMinutes?: number;
  /**
   * @deprecated Unread since think 4.0 (AGT-2861): retro curation, whose
   * relegate pass this paced, is gone. Kept so an existing config file
   * still parses.
   */
  retroRelegateAfterRuns?: number;
  /**
   * @deprecated Unread since think 4.0 (AGT-2861): the daemon no longer runs
   * a retro curation loop. Kept so an existing config file still parses.
   */
  curationIntervalHours?: number;
  /**
   * Cadence, in hours, at which the daemon prunes stale, locally-rebuildable
   * embedding BLOBs from each cortex L2 and VACUUMs reclaimed space. The prune
   * clears embeddings on tombstoned rows, which recall no longer uses, so it
   * frees disk and per-query RAM without losing content, keyword recall,
   * or the L1 source of truth (cleared rows can be re-embedded via `think
   * reindex`).
   *
   * Set to `0` (or any value ≤ 0) to disable the scheduled loop entirely.
   * Default: 24. Requires a daemon restart to take effect.
   */
  pruneIntervalHours?: number;
  /**
   * @deprecated think 4.0 (AGT-2856): nothing reads this. It was the grace
   * window before a hidden row's embedding was cleared; 4.0 hides nothing and
   * no longer clears live rows' embeddings. Declared so a config that still
   * carries it type-checks and round-trips through `saveConfig` untouched.
   */
  pruneSupersededGraceDays?: number;
  /**
   * Retention window, in days, for the local usage-telemetry log
   * (`~/.think/usage.db`, table `retro_surfacings`, which stored each recall
   * query that surfaced a retro; think 4.0 writes no new rows, AGT-2862). The
   * daemon's scheduled prune loop deletes
   * rows older than this on every pass. Default: 90. Set to `0` (or any value
   * ≤ 0) to keep rows forever. Runs on the `pruneIntervalHours` cadence, so
   * `pruneIntervalHours = 0` also stops the age-out.
   */
  usageRetentionDays?: number;
  /**
   * @deprecated Unread since think 4.0 (AGT-2860): the retro length floor is
   * gone. Kept so an existing config file still parses.
   */
  retroMinLength?: number;
  /**
   * @deprecated Unread since think 4.0 (AGT-2860): the retro near-duplicate
   * fold is gone. Kept so an existing config file still parses.
   */
  retroNearDupThreshold?: number;
  /**
   * @deprecated Unread since think 4.0 (AGT-2861): it weighted retro
   * promotion, and retro curation is gone. Kept so an existing config file
   * still parses.
   */
  retroValueSignal?: Record<string, unknown>;
  /**
   * Persistent opt-in to ship cortex content to Anthropic via the Claude
   * Agent SDK (`think long-term backfill`, `think summary`, `think dashboard`,
   * terminal-event curation). The CLI fails closed if this is `false`/
   * unset AND `THINK_LLM_CONSENT` env var is also unset (AGT-065).
   */
  llmConsent?: boolean;
  /**
   * @deprecated think-3 (AGT-1303): nothing reads this. It capped the removed
   * engram-curation prompt. See `curateEveryN` for why it is still declared.
   */
  curatorPromptCharCap?: number;
  /**
   * Which LLM backend think's curation calls should use.
   *
   * - `'auto'` (default) — local-first: route to the local model when one is
   *   configured (`local.endpoint` set) and the task fits its context budget;
   *   fall back to Anthropic only when the task is too big AND LLM consent is
   *   granted. With no `local.endpoint` set, `'auto'` behaves exactly as
   *   pre-local-first think did (Anthropic via the Claude Agent SDK) — so the
   *   feature is inert until a user opts in by configuring an endpoint.
   * - `'local'` — local only. Never ships to Anthropic; if a task overflows the
   *   local context budget the call is skipped with a warning.
   * - `'anthropic'` — Anthropic only (the legacy path).
   *
   * Env override: `THINK_LLM_PROVIDER`.
   */
  llmProvider?: 'auto' | 'local' | 'anthropic';
  /** Local OpenAI-compatible LLM backend (oMLX/Qwen). See `LocalLlmConfig`. */
  local?: LocalLlmConfig;
  /**
   * Provider-agnostic LLM configuration. When `llm.providers` is set it
   * supersedes `llmProvider` + `local`. See `LlmConfig`.
   */
  llm?: LlmConfig;

  /**
   * Team settings (think-cli#123). `trusted` lists the cortexes whose team
   * settings document this machine's user has agreed to apply, via
   * `think team trust`. `declined` lists the cortexes whose document the user
   * has dismissed with `think team decline`: not applied, and not mentioned
   * again until it changes. A cortex in neither list has its document
   * mentioned once by `think update` and reported by `think doctor`. See
   * `lib/team-settings.ts`.
   */
  team?: { trusted?: string[]; declined?: string[] };
  /**
   * Per-source trust tier policy (AGT-466). Declares a priority-ordered list
   * of `selector → tier` rules that classify every recall entry as one of
   * `trusted`, `untrusted`, or `quarantined`. First-match-wins. An implicit
   * final rule `* → untrusted` is always appended — the fail-safe default.
   *
   * When this block is absent OR `rules` is empty, the shipped defaults apply:
   *   - `self`    → `trusted`
   *   - everything else → `untrusted`   (implicit `* → untrusted`)
   *
   * Nothing is `quarantined` by default — a user who never writes a rule sees
   * byte-identical recall output compared to pre-AGT-466 (tier filtering is
   * entirely opt-in via `--trust-tier` / `--exclude-trust-tier` flags).
   *
   * Selector grammar: identical to `--source`/`--exclude-source` selectors
   * (`self`, `unknown`, `peer`, `proxy`, `peer:<name>`, `proxy:<connector>`),
   * extended to also accept `*` as a wildcard that matches every provenance.
   * See `validateTrustTierSelector` in `daemon/recall.ts`.
   */
  trustTiers?: TrustTiersConfig;
  /**
   * Use git plumbing (hash-object / read-tree / commit-tree / update-ref) to
   * append cross-cortex L1 writes directly to the cortex branch ref, instead
   * of checking that branch out into the shared worktree first (#70 Option B,
   * iterative-learning-v2 §6 / AGT-458).
   *
   * The plumbing path never runs `git switch` on the shared worktree, which
   * removes the cross-cortex switch race that was the root of the
   * #70/#65/#69 fragility class. Default `true`. Set to `false` to fall back
   * to the legacy switch+commit worktree path (kept as a reversible escape
   * hatch while the plumbing path soaks).
   */
  plumbingWrites?: boolean;
  /**
   * Minimum number of commits by which the local cortex clone must trail
   * `origin/<branch>` before the push-debouncer takes the force-reset path on
   * attempt 1, bypassing the normal append-then-push round-trip (AGT-478 AC #3).
   * Default 10.
   *
   * - A value of 1 means the force-reset path is taken on attempt 1 whenever
   *   the clone is at all behind origin.
   * - A value of 0 disables the large-behind short-circuit entirely (force-reset
   *   still happens on attempt 2+ after a push rejection, but attempt 1 always
   *   tries the normal append-then-push path first).
   */
  largeBehindThreshold?: number;
}

/**
 * Configuration for the local, OpenAI-compatible LLM backend (oMLX/Qwen, the
 * same server hal9k's `localqwen up` drives). think POSTs to
 * `<endpoint>/chat/completions` with a Bearer token. Every field has an env
 * override so CI/agents can point at a different server without editing config.
 */
export interface LocalLlmConfig {
  /**
   * OpenAI-compatible base URL, e.g. `http://localhost:8080/v1`. When unset,
   * local routing is disabled and `llmProvider: 'auto'` falls back to the
   * Anthropic path. Env override: `THINK_LOCAL_ENDPOINT`.
   */
  endpoint?: string;
  /**
   * Model id served at the endpoint (e.g. a Qwen id from `GET <endpoint>/models`).
   * Required when `endpoint` is set. Env override: `THINK_LOCAL_MODEL`.
   */
  model?: string;
  /**
   * Bearer token for the local endpoint. Defaults to `"lm-studio"` (matching
   * hal9k's default for local servers that ignore auth). Env override:
   * `THINK_LOCAL_API_KEY`.
   */
  apiKey?: string;
  /**
   * Token budget used to decide whether a task fits the local model. The router
   * estimates the prompt at ~chars/4 tokens; if the estimate exceeds this
   * budget it routes to Anthropic (auto) or skips (local). Leave headroom below
   * the model's true context window for the response. Default: 28_000.
   * Env override: `THINK_LOCAL_CTX_BUDGET`.
   */
  ctxBudget?: number;
  /**
   * Request deadline in ms. Default: 900_000. Without an explicit deadline
   * Node/undici imposes ~300s and reports the abort as an unreachable server,
   * which is badly misleading for a large model that is simply still working.
   * Env override: `THINK_LOCAL_TIMEOUT_MS`.
   */
  timeoutMs?: number;
  /**
   * Send `chat_template_kwargs: { enable_thinking: false }` — stops Qwen-style
   * reasoning models spending a structured-output budget on a preamble that is
   * then discarded. Env override: `THINK_LOCAL_DISABLE_THINKING`.
   */
  disableThinking?: boolean;
}

/**
 * One entry in the LLM provider registry (`cortex.llm.providers`). A provider
 * is a place think can send a completion request. Two transports exist:
 *
 *   kind: 'openai'    — anything speaking OpenAI `/chat/completions`. An
 *                       on-device oMLX/Qwen or LM Studio server, vLLM, OpenAI,
 *                       DeepSeek, OpenRouter, Together. Requires `endpoint`.
 *   kind: 'anthropic' — the Claude Agent SDK path (subscription billing).
 *
 * The registry is what makes think provider-agnostic: point `endpoint` wherever
 * you like and give the entry a name, then reference that name from
 * `cortex.llm.default` or `cortex.llm.operations`.
 */
export interface LlmProviderConfig {
  /** Transport. `'openai'` covers every OpenAI-compatible server. */
  kind: 'openai' | 'anthropic';
  /** Base URL including the version segment, e.g. `http://127.0.0.1:8000/v1`. Required for `kind: 'openai'`. */
  endpoint?: string;
  /**
   * Model id to request. For a single-model local server this is the served
   * id. On `kind: 'anthropic'` it is the model every operation routed to this
   * provider calls; leave it out and each operation uses its own built-in
   * model (see `OPERATION_DEFAULT_MODELS` in `lib/llm/router.ts`).
   */
  model?: string;
  /**
   * Literal bearer token. Prefer `apiKeyEnv` — a key written here lands in a
   * config file that syncs. Defaults to `"lm-studio"` (servers that ignore auth).
   */
  apiKey?: string;
  /** Name of an env var holding the bearer token. Takes precedence over `apiKey`. */
  apiKeyEnv?: string;
  /**
   * Whether a call to this provider sends cortex content OFF this machine.
   * This is the field the consent gate keys on — not the provider's name, and
   * not whether it happens to be called "local".
   *
   * When omitted it is INFERRED from `endpoint`: a loopback host
   * (localhost / 127.0.0.1 / ::1) is treated as on-machine, anything else as
   * off-machine. `kind: 'anthropic'` is always off-machine. Set it explicitly
   * to `false` to declare a trusted host on your own network as on-machine.
   *
   * Default-deny is deliberate: an unannotated `https://api.openai.com/v1`
   * must not be able to quietly bypass a gate the user set precisely to stop
   * their memory store leaving the machine.
   */
  offMachine?: boolean;
  /**
   * Token budget used to decide whether a task fits this provider. Estimated
   * at ~`CHARS_PER_TOKEN` chars/token; over budget routes to the fallback or
   * skips. Leave headroom below the true context window for the response.
   * Default: 28_000.
   */
  ctxBudget?: number;
  /**
   * Request deadline in ms. Default: 900_000 (15 min). Raise for large prompts
   * on slow local hardware — a 27B model prefilling 30k tokens and then
   * generating can exceed ten minutes, and the old implicit 300s cutoff
   * reported that as an unreachable server.
   */
  timeoutMs?: number;
  /**
   * Send `chat_template_kwargs: { enable_thinking: false }`. Useful for Qwen3
   * and other reasoning models, whose preamble otherwise consumes the output
   * budget of a structured-output call. Ignored by servers that don't know it.
   */
  disableThinking?: boolean;
}

/**
 * Provider-agnostic LLM configuration (`cortex.llm`).
 *
 * Supersedes the two-provider `cortex.llmProvider` + `cortex.local` pair, which
 * still works and is bridged onto this shape at load time — see
 * `resolveLlmSettings` in lib/llm/router.ts. When `cortex.llm.providers` is
 * present it wins.
 *
 * Example:
 *
 * ```json
 * "llm": {
 *   "providers": {
 *     "qwen":     { "kind": "openai", "endpoint": "http://127.0.0.1:8000/v1",
 *                   "model": "Qwen3.8-27B-MLX-4bit", "disableThinking": true },
 *     "deepseek": { "kind": "openai", "endpoint": "https://api.deepseek.com/v1",
 *                   "model": "deepseek-chat", "apiKeyEnv": "DEEPSEEK_API_KEY" },
 *     "claude":   { "kind": "anthropic" }
 *   },
 *   "default": "qwen",
 *   "operations": { "summary": "deepseek" },
 *   "fallback": "claude"
 * }
 * ```
 */
export interface LlmConfig {
  /**
   * Named providers. Names are arbitrary; they are referenced below.
   *
   * Setting this switches think into registry mode, which also changes what
   * `THINK_LLM_PROVIDER` means: in legacy mode it takes `auto` / `local` /
   * `anthropic`, but in registry mode it must name one of these providers. A
   * shell profile still exporting the legacy value is ignored, with a warning
   * on stderr — it is not silently treated as a provider name.
   */
  providers?: Record<string, LlmProviderConfig>;
  /** Provider used by any operation without an explicit mapping. */
  default?: string;
  /**
   * Per-operation provider selection, keyed by operation name. Lets a cheap
   * model handle summaries while curation runs somewhere stronger, or keeps
   * one sensitive operation on-device while the rest use a hosted API.
   *
   * Recognised names (see `ALL_OPERATIONS` in lib/llm/router.ts):
   *   `curation`         unrouted since AGT-1303 (the default operation)
   *   `event-detection`  unrouted since AGT-1303
   *   `episode`          unrouted since AGT-1303
   *   `terminal-event`   terminal-event curation (`think serve`)
   *   `summary`          `think summary`
   *   `dashboard`        `think dashboard` status digest
   *   `long-term`        `think long-term backfill`
   *
   * Retired in think 4.0 (accepted with a note, see RETIRED_OPERATIONS in
   * lib/retired-settings.ts): `compaction`, `supersession`, `retro-dedupe`.
   *
   * NOT routable: the dashboard's `ask` is agentic (multi-turn, MCP tools) and
   * does not fit the one-shot client contract — it stays on the Agent SDK. See
   * `answerThinkQuestion` in lib/claude.ts.
   *
   * STRUCTURED OUTPUT — how hard the shape is enforced varies by operation, and
   * it matters when picking a provider for one:
   *
   *   `curation`, `event-detection`, `terminal-event` — send a
   *     schema, but enforcement is ASYMMETRIC: advisory on Anthropic (whose
   *     prompts are tuned to emit JSON unaided) and enforced on OpenAI-
   *     compatible servers via `response_format`. Routing one of these to a
   *     local model that ignores `response_format` leaves only the prompt
   *     holding the shape — expect parse failures from a small model.
   *
   *   `episode`, `summary`, `dashboard`, `long-term` — no schema; the output is
   *     prose or is parsed leniently.
   *
   * In short: for anything above `episode`, prefer a provider whose server
   * honours `response_format: json_schema`. A model that ignores it fails shape
   * validation and the work is skipped, not silently corrupted.
   */
  operations?: Record<string, string>;
  /**
   * Where to go when the chosen provider cannot handle a task (prompt over its
   * `ctxBudget`, or a runtime context overflow). A provider name, or `'skip'`
   * to leave the work pending. Default: `'skip'`.
   *
   * A fallback that is off-machine still requires LLM consent; without consent
   * the router skips rather than sending.
   */
  fallback?: string;
}

export interface SubscriptionsConfig {
  /** Base URL of the `think serve` proxy (no trailing slash). */
  proxyUrl: string;
  /** Bearer token matching the proxy's `THINK_TOKEN`. */
  token: string;
  /**
   * Per-subscription cursor: highest `server_seq` already pulled into the
   * local engram DB. `think subscribe poll` resumes from `cursors[id] + 0`
   * via `?since=<cursor>`. Stored in the same `config.json` (mode 0600);
   * fine for tens of subscriptions, flag a follow-up if a real user racks
   * up hundreds and the file gets noisy.
   */
  cursors?: Record<string, number>;
  /**
   * Local copy of the per-subscription JSONPath-subset redact selectors
   * (AGT-066), kept for `think subscribe show`. The selectors that take
   * effect live on the proxy (AGT-2337), which `redact-set` writes first;
   * the proxy's curator applies them after its baseline PII strip, before
   * the LLM call. Selector format is `$.a.b.c.d`
   * or `a.b.c.d` (leading `$.` optional, no array indices/wildcards/
   * filters). See `src/lib/subscribe-redact.ts`.
   */
  redact?: Record<string, string[]>;
}

/** The largest limit `think about` accepts, so one call cannot return without bound. */
export const MAX_ABOUT_LIMIT = 50;

/**
 * How close a past search must be to count, when neither the call nor config
 * says. Recall's `tagBoost` uses the same number. Measured with this
 * embedding model on short search texts: two unrelated searches score about
 * 0.5 to 0.6, rewordings of one search mostly 0.75 and up, and searches on the
 * same subject with a different purpose in between. A number to tune in use.
 */
export const DEFAULT_ABOUT_THRESHOLD = 0.75;

/** Settings for `think about` (think 4.0, AGT-2845). */
export interface AboutConfig {
  /**
   * The most memories `think about` returns. A whole number from 1 to 50.
   *
   * Default: 5
   */
  limit?: number;

  /**
   * How close a past search must be to the search text given to `think about`
   * for its tags to count: the cosine similarity of the two search texts'
   * embeddings, in [−1, 1]. A tag counts when its search is at least this
   * close. Raise it to return less; lower it to return more.
   *
   * Default: 0.75
   */
  threshold?: number;
}

export interface SearchConfig {
  /**
   * Vector search engine. `"brute-force"` runs cosine over all L2 BLOBs
   * in-process — fast enough for <50K vectors. `"sqlite-vec"` loads the
   * sqlite-vec extension for ANN-style search; falls back to brute-force if
   * the extension cannot be loaded (e.g. unsupported OS / Node build).
   * Default: `"brute-force"`.
   */
  engine?: 'brute-force' | 'sqlite-vec';
}

export interface DaemonConfig {
  /**
   * Windows-only TCP fallback port. On macOS/Linux the daemon binds a Unix
   * domain socket; this field is ignored on those platforms.
   * Default: 47821.
   */
  tcpPort?: number;
}

export interface RecallConfig {
  /**
   * How the managed block tells agents to recall (think-cli#126):
   *
   *   "hook"  context is injected by the UserPromptSubmit hook.
   *   "mcp"   agents call the `think_recall` MCP tool.
   *   "cli"   agents run `think recall "<topic>"` in a shell; neither
   *           integration is needed, and `think doctor` does not ask for them.
   *
   * Set with `think init --recall <mode>`; `think update` keeps it. Absent
   * (auto), the block follows what is registered: both, one, or neither
   * (which reads as "cli"). An unrecognised value reads as absent.
   *
   * Default: unset (auto)
   */
  mode?: 'hook' | 'mcp' | 'cli';

  /**
   * The cortexes recall and `think about` search when no scope or cortex is
   * given. Lets a machine keep a small cortex of memories agents read by
   * default, beside larger ones they read only when asked (`--scope all`, or
   * `-C <name>`). Names with no local cortex are skipped; if none is left,
   * every cortex is searched, with a note in the daemon log. `think config set`
   * says which names it cannot find.
   *
   * Tagging is not limited by it: an id found with `--scope all` can be tagged.
   *
   * Default: unset (every locally known cortex)
   */
  cortexes?: string[];

  /**
   * How much recall favours recent entries: the most that age can take off a
   * score, where a score is otherwise the cosine similarity.
   *
   * Age is relative to the other candidates for the same search, pooled across
   * cortexes: the newest loses nothing, the oldest loses `recencyDecay`, and
   * the rest lose a share by their place in date order. It is never measured
   * against today.
   *
   * Candidates mostly score between 0.6 and 0.8, so 0.05 settles close calls;
   * 0.2 or more makes recency outrank similarity.
   *
   * Set to `0` to rank by similarity alone.
   *
   * Default: 0.05
   */
  recencyDecay?: number;

  /**
   * How much recall favours a memory that was tagged under searches similar to
   * the current one: this much is added to its score for each distinct similar
   * search that tagged it, up to three. A search is similar when it is at
   * least `about.threshold` close.
   *
   * It changes the order of the matches only. A memory below the relevance
   * floor is not returned because it is tagged, unless `tagRescue` is on.
   *
   * Candidates mostly score between 0.6 and 0.8 and neighbours are often 0.01
   * to 0.03 apart, so 0.05 moves a tagged memory up a few places.
   *
   * Default: 0 (off)
   */
  tagBoost?: number;

  /**
   * Whether a memory tagged under at least one search similar to the current
   * one can come back however low its own similarity is. A search is similar
   * when it is at least `about.threshold` close.
   *
   * When true, such a memory is not held to the relevance floor, and it is
   * looked at even when many other memories are closer to the search. It is
   * then ranked by score with the rest, so it can still miss the limit. It
   * works with `tagBoost` at 0; the two are usually set together.
   *
   * Default: false
   */
  tagRescue?: boolean;

  /**
   * Absolute cosine-similarity floor for recall (AGT-456 / design doc §5 M2).
   *
   * Any candidate whose raw cosine similarity (in [−1, 1], BEFORE recency
   * reweighting) is below this floor is excluded from the result set. This
   * stops sparse cortexes from surfacing garbage-tier matches just because
   * they are the best of a bad top-K — a query with no above-floor matches
   * returns zero entries rather than low-similarity junk.
   *
   * An entry holding enough of the search's words is exempt: see
   * KEYWORD_MIN_COVERAGE in daemon/recall.ts.
   *
   * Reuses the compaction-triage 0.6 as a starting point; tune after a sweep
   * against the usage corpus (design doc §8 open question).
   *
   * The floor is inapplicable in the FTS-fallback path (no embeddings, hence
   * no cosine to compare) — FTS results are ranked by the FTS5 engine and
   * carry `similarity: 0`, so the floor is intentionally NOT applied there.
   *
   * Range: [−1, 1]. Set to `-1` (or any value ≤ −1) to disable the floor.
   *
   * Default: 0.6
   */
  relevanceFloor?: number;

  /**
   * @deprecated Unread since think 4.0 (AGT-2862): recall ranks retros like
   * any memory. Kept so an existing config file still parses.
   */
  qualityBoost?: number;

  /**
   * @deprecated Unread since think 4.0 (AGT-2862): recall ranks retros like
   * any memory. Kept so an existing config file still parses.
   */
  qualityPenalty?: number;

  /**
   * Additive boost (iterative-learning v3 — retro locality) applied to a recall
   * candidate tagged with the caller's active working context
   * (`repo:<context>`), where context is the git-repo basename the command runs
   * in. Surfaces lessons for the current codebase first without hard-filtering
   * out cross-context lessons. Applied after recency weighting. Only affects
   * rows carrying the
   * matching `repo:` topic; ignored when no context is supplied.
   *
   * Set to `0` to disable.
   *
   * Default: 0.1
   */
  contextBoost?: number;
}

/** What the hook searches with: see {@link HookConfig.mode}. */
export type HookMode = 'tags' | 'prompt';

/** The lowest score the hook injects in "prompt" mode, when config does not say. */
export const DEFAULT_HOOK_MIN_SCORE = 0.68;

/** Settings for the Claude Code prompt hook (`think hook install`). */
export interface HookConfig {
  /**
   * How the hook finds memories to add to a prompt:
   *
   *   "tags"    look up the searches the agent has run in the session, and add
   *             memories tagged under similar ones. Your message is not used.
   *   "prompt"  run recall with your message, and add the memories that score
   *             at least `minScore`. Messages under 20 characters are skipped.
   *
   * An unrecognised value reads as "tags". Read on every prompt.
   *
   * Default: "tags"
   */
  mode?: HookMode;

  /**
   * In "prompt" mode, the lowest recall score a memory needs to be added.
   * Raise it to add less; lower it to add more. A score is the similarity to
   * the message plus any boosts, less up to `recall.recencyDecay` for age, so
   * it can pass 1. From -1 to 2.
   *
   * Default: 0.68
   */
  minScore?: number;
}

/**
 * Tier value for a trust tier rule or a classified entry (AGT-466).
 *
 * - `trusted`      — content authored by sources the user explicitly trusts
 *                    (default: `self` entries). Surfaced normally.
 * - `untrusted`    — content from sources the user has not explicitly trusted
 *                    (default: all non-self entries). Surfaced normally unless
 *                    `--trust-tier` filtering is active.
 * - `quarantined`  — content the user wants excluded from recall and curation
 *                    by default. Silently dropped unless `--include-quarantined`
 *                    is passed. Nothing is quarantined by default.
 */
export type TrustTier = 'trusted' | 'untrusted' | 'quarantined';

/**
 * A single selector → tier rule in the `trustTiers.rules` list (AGT-466).
 *
 * `match` is a provenance selector (same grammar as `--source`/`--exclude-source`,
 * extended to accept `*` as a wildcard). `tier` is the trust tier to assign when
 * the entry's provenance matches `match`. First-match-wins across all rules.
 */
export interface TrustTierRule {
  /**
   * Provenance selector that triggers this rule. Valid values:
   *   `self`, `unknown`, `peer`, `proxy`, `peer:<name>`, `proxy:<connector>`, `*`.
   * `peer` matches all `peer:*` values; `proxy` matches all `proxy:*` values;
   * `*` matches everything. See `validateTrustTierSelector` in `daemon/recall.ts`.
   */
  match: string;
  /**
   * Trust tier assigned to entries whose provenance matches `match`.
   */
  tier: TrustTier;
}

/**
 * Per-source trust tier configuration (AGT-466). Lives at `cortex.trustTiers`
 * in `~/.config/think/config.json`.
 */
export interface TrustTiersConfig {
  /**
   * Ordered list of selector → tier rules. First-match-wins. The implicit
   * final rule `* → untrusted` is always appended after all explicit rules,
   * so any provenance not matched by a user-written rule resolves to `untrusted`.
   *
   * An empty (or absent) `rules` array is equivalent to having no `trustTiers`
   * block at all — the shipped defaults apply: `self → trusted`, everything
   * else → `untrusted`.
   */
  rules?: TrustTierRule[];
}

/**
 * Compaction was removed in think 4.0 (AGT-2854), and every key in this
 * block is retired (AGT-2858): a config that carries one still loads, and
 * `getConfig` prints one "retired in think 4.0" note (lib/retired-settings.ts).
 * The type is kept so such a config type-checks and round-trips through
 * `saveConfig` untouched. Nothing reads `supersedeMinCosine` either:
 * retro supersession was removed too (AGT-2859).
 */
export interface CompactionConfig {
  /**
   * Master kill-switch for write-time compaction. Set to `false` to disable
   * all compaction LLM calls without revoking general LLM consent. Jobs
   * already in the queue are drained (no-op skips) rather than dropped —
   * consistent with triage-gate skip behaviour. Defaults to `true` when
   * absent.
   *
   * Use case: emergency stop when the LLM produces bad supersession results
   * without disabling retro supersession checks or other LLM features.
   *
   * Default: true
   */
  enabled?: boolean;

  /**
   * Cosine similarity threshold for the compaction triage gate (AGT-300).
   *
   * Before calling the LLM, the worker searches L2 for the top-K most
   * similar entries in the same cortex. If max(candidate.cosine) is below
   * this threshold, the LLM call is skipped — the new entry is net-new on
   * its topic and there is nothing to fold.
   *
   * Range: [−1, 1]. Higher = stricter (more entries skip LLM). The default
   * 0.6 is a rough heuristic; tune after observing your corpus in alpha.
   *
   * Default: 0.6
   */
  triageThreshold?: number;

  /**
   * Pairwise cosine floor for accepting an LLM-proposed supersession
   * (issue #87). A candidate whose similarity to the new entry is below this
   * is never superseded, regardless of what the LLM proposed. Backstops the
   * structural evidence gate (shared topic / named entity), which is the
   * primary guard. Applied to compaction and retro supersession.
   *
   * No longer used: both were removed in think 4.0 (AGT-2854, AGT-2859).
   *
   * To disable, set to -1: cosine similarity is never below -1, so nothing
   * is filtered (the comparison is strict `similarity < floor`).
   *
   * Default: 0.4
   */
  supersedeMinCosine?: number;

  /**
   * What happens to the older entries a compaction says its new entry
   * replaces (think-cli#133):
   *
   *   "apply"  hide them from recall on this machine.
   *   "hold"   hide nothing; record each as a proposal for
   *            `think supersession list --proposed`.
   *   "off"    hide nothing and record nothing.
   *
   * Retired: compaction was removed in think 4.0. Nothing reads it, and a
   * team document that sets it has the key listed as retired.
   *
   * Default: "apply"
   */
  supersedes?: 'apply' | 'hold' | 'off';

  /**
   * Path to a curation glossary file of `TERM = expansion` lines
   * (think-cli#122). Entries whose term appears in the entry being compacted
   * (or its candidates) are given to the compaction model as the only
   * expansions it may use for those terms. Falls back to the
   * `THINK_CURATION_GLOSSARY` env var when absent. An unreadable file logs
   * one warning and compaction continues without a glossary.
   *
   * Default: unset (no glossary)
   */
  glossaryPath?: string;

  /**
   * The four backfill settings below no longer do anything (think 4.0,
   * AGT-2853): the daemon picks nothing up for compaction by itself, not at
   * start and not on a timer. Retired like the rest of the block; the daemon
   * logs once at start when one is set.
   */
  startupBackfill?: 'own' | 'all' | 'off';
  /** No longer used (see `startupBackfill`). */
  startupBackfillCap?: number;
  /** No longer used (see `startupBackfill`). */
  designated?: boolean;
  /** No longer used (see `startupBackfill`). */
  designatedIntervalMinutes?: number;
}

export interface ProxyConfig {
  /**
   * WebSocket URL of the think-v3 proxy server (ws:// or wss:// only).
   * When set, the daemon connects and listens for near-realtime push
   * notifications; on push it fetches immediately instead of waiting for
   * the next poll interval.
   * Set via `think config set proxy.url <url>`.
   * Requires daemon restart for changes to take effect.
   */
  url?: string;
}

/**
 * A stdio MCP server an org wants the dashboard's agentic prompt box to be
 * able to search (e.g. a Linear MCP server, to cross-check tickets).
 */
export interface DashboardMcpServer {
  type?: 'stdio';
  command: string;
  args?: string[];
  /** Tool names to allow, namespaced `mcp__<name>__<tool>`. */
  allowedTools?: string[];
}

/** One panel on the dashboard. */
export interface DashboardPanel {
  /** Stable key the digest emits / the view renders. */
  key: string;
  title: string;
  /** CSS color for the dot accent. */
  accent?: string;
  /**
   * 'digest' — an AI bucket; `desc` tells the model what belongs here.
   * 'today'  — a raw, AI-free list that live-tails the work-log for today.
   */
  render?: 'digest' | 'today';
  /** For render:'digest' — what the model should put in this bucket. */
  desc?: string;
}

/**
 * Heavy customization surface for `think dashboard`. Every field is optional;
 * omitting the whole block reproduces the built-in three-panel default.
 */
export interface DashboardConfig {
  /** Path to a custom view .tsx (absolute, or relative to cwd). */
  view?: string;
  /** Days of work-log history the digest summarizes. Default 7. */
  windowDays?: number;
  /** Panels, in order. Defaults to working-on / shipped-today / unfinished. */
  panels?: DashboardPanel[];
  /** Override the digest model / extra system guidance. */
  digest?: { model?: string; prompt?: string };
  /** Extra MCP servers the agentic prompt box may search, keyed by name. */
  ask?: { servers?: Record<string, DashboardMcpServer>; model?: string; maxTurns?: number };
}

export interface Config {
  peerId: string;
  syncPort: number;
  cortex?: CortexConfig;
  paused?: boolean;
  subscriptions?: SubscriptionsConfig;
  search?: SearchConfig;
  daemon?: DaemonConfig;
  recall?: RecallConfig;
  about?: AboutConfig;
  hook?: HookConfig;
  compaction?: CompactionConfig;
  proxy?: ProxyConfig;
  dashboard?: DashboardConfig;
}

export function getConfigDir(): string {
  return getThinkConfigDir();
}

function configPath(): string {
  return path.join(getConfigDir(), 'config.json');
}

export function saveConfig(config: Config): void {
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
}

// Module-local guard so a long-lived process that calls getConfig() many
// times only emits the v2 deprecation banner once. The persisted file is
// rewritten on the first call so subsequent processes never re-warn.
let legacyServerWarned = false;

// Retired settings (lib/retired-settings.ts) are NOT pruned from the file:
// they are inert, the user may have set them deliberately, and rewriting
// someone's config to delete a harmless key is a worse trade than one line of
// stderr. The note is advisory — never an error, never a non-zero exit — so a
// config carrying one keeps working exactly as it does without it.
//
// Same once-per-process guard as legacyServerWarned: getConfig() is called
// many times per invocation (every command, plus the daemon's loops), and the
// note is a nudge, not a log stream.
let retiredKeysWarned = false;
const retiredKeysNoted = new Set<string>();

/** The retired keys this process's "retired" note has already named. */
export function retiredKeysNotedThisProcess(): ReadonlySet<string> {
  return retiredKeysNoted;
}

export function getConfig(): Config {
  const fp = configPath();
  if (fs.existsSync(fp)) {
    const raw = fs.readFileSync(fp, 'utf-8');
    const parsed = JSON.parse(raw) as Config & { cortex?: { server?: { url?: unknown } } };
    if (parsed.cortex && 'server' in parsed.cortex) {
      // Echo the dropped URL (token stays redacted) so a user who upgrades,
      // runs anything, then realizes they wanted to migrate has a trace
      // they can paste into a v1 invocation. Token is intentionally never
      // surfaced — it lands in stderr/cron logs/scrollback otherwise.
      const droppedUrl = typeof parsed.cortex.server?.url === 'string' ? parsed.cortex.server.url : null;
      // Side-channel backup before the destructive prune. Most users don't
      // back up ~/.think/config.json; if they miss the one-shot stderr
      // banner (cron, piped output, scrollback), the URL/token are gone.
      // Same dir, same perms (0o600 enforced via fs.writeFileSync mode).
      const backupPath = `${fp}.pre-v2-prune`;
      let backupOk = false;
      try {
        fs.writeFileSync(backupPath, raw, { mode: 0o600 });
        backupOk = true;
      } catch {
        // Backup failure is non-fatal but load-bearing for recovery — the
        // banner copy below branches on backupOk so the user is never
        // told a backup exists when it doesn't.
      }
      delete parsed.cortex.server;
      if (!legacyServerWarned) {
        legacyServerWarned = true;
        const urlLine = droppedUrl
          ? `       URL was: ${droppedUrl}  (token redacted)\n`
          : '';
        // Backup status is load-bearing: a user who reads "backup written"
        // and then deletes their notes assuming they have a fallback has
        // lost data. Fail loud when the backup didn't take.
        const backupLine = backupOk
          ? `       A backup of the pre-prune config was written to ${backupPath} (mode 0600).\n`
          : `       WARNING: failed to write a backup to ${backupPath}.\n` +
            `       The URL echoed above is your only record of the dropped server config.\n`;
        process.stderr.write(
          `think: dropped legacy \`cortex.server\` from ${fp} — the http backend retired in v2.\n` +
          urlLine +
          backupLine +
          '       If you have data on the v1 http backend, downgrade to think-cli v1 and run\n' +
          '         `think cortex migrate --to fs --path <path>`\n' +
          '       FIRST to preserve it. Then upgrade and run `think cortex setup --fs <path>`.\n' +
          '       If you have no data to preserve, run `think cortex setup --fs <path>` directly.\n',
        );
      }
      saveConfig(parsed);
    }
    if (!retiredKeysWarned) {
      const retired = retiredSettingsInConfig(parsed);
      if (retired.length > 0) {
        retiredKeysWarned = true;
        for (const setting of retired) retiredKeysNoted.add(setting.key);
        for (const line of retiredSettingsNotes(retired, fp)) process.stderr.write(`${line}\n`);
      }
    }
    return parsed;
  }

  const config: Config = {
    peerId: uuidv4(),
    syncPort: 47821,
  };
  saveConfig(config);
  return config;
}

/**
 * Returns this peer's stable UUID. Self-heals legacy configs that pre-date
 * the auto-generated `peerId` field by minting one and persisting it back —
 * users on an older install don't need to delete their config to upgrade.
 */
export function getPeerId(): string {
  const config = getConfig();
  if (typeof config.peerId === 'string' && config.peerId.length > 0) {
    return config.peerId;
  }
  config.peerId = uuidv4();
  saveConfig(config);
  return config.peerId;
}

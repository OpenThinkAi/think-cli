import { Command, Option } from 'commander';
import chalk from 'chalk';
import { getConfig } from '../lib/config.js';
import { searchMemories, getMemories, liveMemoryIdNeighbours } from '../db/memory-queries.js';
import {
  searchLongTermEvents,
  getLongTermEventById,
  getRecentLongTermEventsForContext,
  getLongTermEvents,
} from '../db/long-term-queries.js';
import type { MemoryRow } from '../db/memory-queries.js';
import type { LongTermEventRow } from '../db/long-term-queries.js';
import { closeCortexDb } from '../db/engrams.js';
import type { RecallScope, RecallEntry } from '../daemon/recall.js';
import { NOTE_FTS_FALLBACK, NOTE_FTS_EXPLICIT, validateKind, validateSince, applyProvenanceFilters, deriveProvenance, validateSourceSelector, applyTrustTierFilters, deriveTrustTier, validateTrustTierValue, emitQuarantineDropNotice, indexedAccessibleCortexNames, cortexExists, noSuchCortexMessage } from '../daemon/recall.js';
import { formatRecallResponse, formatRecallJson, cortexSet, DEFAULT_RECALL_LIMIT } from '../lib/recall-format.js';
import { detectWorkingContext, normalizeContext } from '../lib/working-context.js';

export function printDecisions(m: MemoryRow): void {
  if (!m.decisions) return;
  try {
    const decisions = JSON.parse(m.decisions) as string[];
    for (const d of decisions) {
      console.log(`    ${chalk.yellow('⚡')} ${chalk.yellow(d)}`);
    }
  } catch { /* skip malformed */ }
}

// Render a list of long-term events with supersession chains.
// Events are grouped into chains (following supersedes links), and each
// chain is rendered chronologically with arrows between entries.
function renderLongTermEvents(cortex: string, events: LongTermEventRow[]): void {
  if (events.length === 0) return;

  // Build a map of id → event for chain walking. Pull in superseded ancestors
  // that weren't in the search results so chains render complete.
  const byId = new Map<string, LongTermEventRow>();
  for (const e of events) byId.set(e.id, e);
  const toFetchAncestor = (id: string) => {
    if (byId.has(id)) return;
    const anc = getLongTermEventById(cortex, id);
    if (anc) byId.set(anc.id, anc);
  };
  for (const e of events) {
    if (e.supersedes) toFetchAncestor(e.supersedes);
  }
  // Walk ancestry fully — if we added an ancestor that itself supersedes
  // someone, chase that too, bounded to avoid cycles.
  for (let depth = 0; depth < 20; depth++) {
    let added = false;
    for (const e of [...byId.values()]) {
      if (e.supersedes && !byId.has(e.supersedes)) {
        toFetchAncestor(e.supersedes);
        added = true;
      }
    }
    if (!added) break;
  }

  // Find chain heads: events no one supersedes. A chain is: head, then
  // whoever supersedes head, then whoever supersedes that, etc.
  const supersedesOf = new Map<string, string>(); // id → who supersedes this id
  for (const e of byId.values()) {
    if (e.supersedes) supersedesOf.set(e.supersedes, e.id);
  }

  const isHead = (e: LongTermEventRow) => !e.supersedes;
  const heads = [...byId.values()].filter(isHead);
  // Events with no link either way — standalones — also render as heads.
  const standalone = heads.filter(e => !supersedesOf.has(e.id));
  const chainHeads = heads.filter(e => supersedesOf.has(e.id));

  const printChain = (head: LongTermEventRow) => {
    let cur: LongTermEventRow | undefined = head;
    let first = true;
    while (cur) {
      const topics = (() => { try { return JSON.parse(cur.topics) as string[]; } catch { return []; } })();
      const topicsTag = topics.length > 0 ? chalk.dim(` [${topics.join(', ')}]`) : '';
      const prefix = first ? '  ' : `    ${chalk.gray('↓')}  `;
      console.log(`${prefix}${chalk.gray(cur.ts.slice(0, 10))}  ${chalk.cyan(cur.kind.padEnd(10))} ${cur.title}${topicsTag}`);
      console.log(`      ${chalk.dim(cur.content)}`);
      const nextId: string | undefined = supersedesOf.get(cur.id);
      cur = nextId ? byId.get(nextId) : undefined;
      first = false;
    }
  };

  // Sort heads by their own ts for consistent output.
  standalone.sort((a, b) => a.ts.localeCompare(b.ts));
  chainHeads.sort((a, b) => a.ts.localeCompare(b.ts));

  for (const h of chainHeads) printChain(h);
  for (const s of standalone) printChain(s);
}

// Long-term events dedupe by id (deterministic, append-only). Memories have no
// stable dedupe id — the same (ts, author, content) can land twice with
// distinct uuidv7s. Callers pick the visible-identity key. First occurrence
// wins, preserving FTS rank in the default path and recency in --all.
function dedupeBy<T>(rows: T[], key: (r: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of rows) {
    const k = key(r);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

/**
 * Renders the "all recent memories + long-term events" view for a cortex.
 * Does NOT close the cortex DB — the caller is responsible for that.
 */
export function renderPersonalAll(cortex: string, { days }: { days: number }): void {
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  const recentMemories = dedupeBy(
    getMemories(cortex, { since: cutoff }),
    m => JSON.stringify([m.ts, m.author, m.content]),
  );
  const allEvents = getLongTermEvents(cortex, { since: cutoff, limit: 200 });

  if (allEvents.length > 0) {
    console.log(chalk.cyan('Long-term history:'));
    renderLongTermEvents(cortex, allEvents);
    console.log();
  }

  if (recentMemories.length > 0) {
    console.log(chalk.cyan(`Team memories (last ${days} days):`));
    for (const m of recentMemories) {
      const ts = m.ts.slice(0, 16).replace('T', ' ');
      console.log(`  ${chalk.gray(ts)} ${chalk.dim(m.author + ':')} ${m.content}`);
      printDecisions(m);
    }
    console.log();
  }

  if (recentMemories.length === 0 && allEvents.length === 0) {
    console.log(chalk.dim('No results found.'));
  }
}


/**
 * AGT-2870: for each result id, the live memory ids next to it in id order in
 * every cortex `think tag` resolves against (the same set: indexed accessible
 * cortexes), so the formatter can lengthen each short id until `think tag`
 * finds only that memory. A read of the memories in the index, two primary-key
 * range reads per id per cortex; never the tags table, never a write (D-3).
 */
function recallIdNeighbours(entries: RecallEntry[]): Map<string, string[]> {
  if (entries.length === 0) return new Map();
  return liveMemoryIdNeighbours(indexedAccessibleCortexNames('think recall'), entries.map(e => e.id));
}

/**
 * Say that recall fell back to keyword search. With --json the note goes to
 * stderr, so stdout holds only the JSON object; otherwise it stays with the
 * text response on stdout.
 */
function printFallbackNote(json: boolean): void {
  if (json) console.error(NOTE_FTS_FALLBACK);
  else console.log(NOTE_FTS_FALLBACK);
}

/**
 * AGT-318: Formatted FTS recall — maps searchMemories results to RecallEntry[]
 * and renders via the pure formatter (formatRecallResponse).
 * Called by the recall action when the daemon is unavailable (FTS degraded mode).
 *
 * AGT-464: accepts `forAgent` to apply <recall-result> wrapping.
 * AGT-465: accepts `sources` / `excludeSources` for provenance filtering.
 * AGT-466: accepts `tiers` / `excludeTiers` / `includeQuarantined` for trust tier filtering.
 */
function runFormattedFtsRecall(
  cortex: string,
  query: string,
  opts: { limit: number; full?: boolean; forAgent?: boolean; sources?: string[]; excludeSources?: string[]; tiers?: string[]; excludeTiers?: string[]; includeQuarantined?: boolean },
): void {
  const { limit } = opts;

  const rawMemories = dedupeBy(
    searchMemories(cortex, query, limit),
    m => JSON.stringify([m.ts, m.author, m.content]),
  );

  // AGT-465: derive activeCortex for provenance tagging on the FTS path.
  // Map MemoryRow to RecallEntry (fts_fallback path; no similarity/score data).
  // The memories table contains kind=memory, kind=retro, kind=event rows.
  // Cast through unknown because MemoryRow type does not expose the kind
  // column yet (it exists in the DB but has not been added to the TS interface).
  const activeCortexForFts = getConfig().cortex?.active;
  const trustRules = getConfig().cortex?.trustTiers?.rules;
  const entries = rawMemories.map(m => {
    const provenance = deriveProvenance(cortex, m.episode_key, activeCortexForFts);
    const trustTier = deriveTrustTier(provenance, trustRules);
    return {
      id: m.id,
      ts: m.ts,
      kind: m.kind ?? null,
      content: m.content,
      topics: [] as string[],
      similarity: 0,
      score: 0,
      cortex,
      compacted_from: null,
      supersedes: [] as string[],
      superseded_by: null,
      superseded_at: null,
      activity_seq: null,
      fts_fallback: true as const,
      provenance,
      trustTier,
    };
  });

  // AGT-465: apply provenance filters post-result on the FTS path.
  const provFilteredEntries = applyProvenanceFilters(entries, opts.sources, opts.excludeSources);
  // AGT-466: apply trust tier filters after provenance filters.
  const { entries: filteredEntries, quarantinedDropped } = applyTrustTierFilters(provFilteredEntries, {
    tiers: opts.tiers,
    excludeTiers: opts.excludeTiers,
    includeQuarantined: opts.includeQuarantined ?? false,
  });
  emitQuarantineDropNotice(quarantinedDropped);

  const cortexes = cortexSet(filteredEntries);
  // Ensure the cortex appears in the set even when results are empty.
  cortexes.add(cortex);

  // AGT-464: wrap in <recall-result> delimiters for agent consumers.
  // AGT-2839: search line, short ids and (agent form) the tag line.
  // AGT-2870: short ids unique across the cortexes `think tag` resolves against.
  console.log(formatRecallResponse(query, filteredEntries, cortexes, {
    full: opts.full,
    forAgent: opts.forAgent,
    liveNeighbours: recallIdNeighbours(filteredEntries),
  }));
}

export const recallCommand = new Command('recall')
  .argument('<query>', 'What to recall')
  .description('Search memories and events')
  // think-3 (AGT-1303): --engrams searched the retired engram tier. Kept
  // registered-but-hidden (rather than dropped outright) so passing it gets
  // our own one-line removal note instead of commander's generic "unknown
  // option" — same pattern as the removed `think sync` fields (AGT-1297).
  // Always exits non-zero.
  .addOption(new Option('--engrams', 'Removed — recall reads memories and events').hideHelp())
  .option('--all', 'Dump all recent memories + long-term events (ignores query for memories)')
  .option('--days <n>', 'Days of memories to include (only with --all)', '14')
  .option('--limit <n>', 'Max results to return (default: 8)', String(DEFAULT_RECALL_LIMIT))
  .option('--full', 'Show each entry in full (default: the first 200 characters, or 2,000 when an agent reads the output)')
  .option('--json', 'Emit one JSON object: {"search": "<search text>", "results": [one object per entry]}; incompatible with --all')
  // think 4.0 (D-1, D-29): recall hides nothing, so the flag has nothing left
  // to include. Still accepted so existing scripts keep working; it prints a
  // one-line note and changes nothing.
  .addOption(new Option('--include-superseded', 'Does nothing: recall returns superseded entries').hideHelp())
  .option('--kind <kind>', 'Filter by entry kind: memory or event (retro searches memories)')
  .option('--topic <topic>', 'Filter by topic — case-insensitive exact match on the entry topics array')
  .option('--context <name>', 'Boost memories tagged repo:<name> (default: the git repo you are in)')
  .option('--no-context', 'Disable the working-context boost (do not auto-detect the repo)')
  .option('--since <date>', 'Only entries at or after this ISO-8601 date (e.g. 2026-05-01)')
  .option('--no-embed', 'Skip semantic ranking; use FTS keyword search (fast, offline, deterministic). Also set by THINK_NO_EMBED=1.')
  .option('--for-agent', 'Wrap each entry in <recall-result> delimiters (auto-enabled on non-TTY stdout)')
  .option('--no-for-agent', 'Disable <recall-result> wrapping even when stdout is non-TTY')
  .option(
    '--source <list>',
    'Only include entries with matching provenance (repeatable; comma-separated): self, peer, proxy, peer:<name>, proxy:<connector>, unknown',
    (val: string, prev: string[]) => {
      const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
      // Validate each selector eagerly so the user gets a clear error before
      // any expensive work (daemon connect, embed call). An unrecognized selector
      // would otherwise silently return zero results.
      for (const sel of parts) {
        try { validateSourceSelector(sel); }
        catch (e) { console.error((e as Error).message); process.exit(1); }
      }
      return [...prev, ...parts];
    },
    [] as string[],
  )
  .option(
    '--exclude-source <list>',
    'Exclude entries with matching provenance (repeatable; comma-separated). Excludes win over --source.',
    (val: string, prev: string[]) => {
      const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
      for (const sel of parts) {
        try { validateSourceSelector(sel); }
        catch (e) { console.error((e as Error).message); process.exit(1); }
      }
      return [...prev, ...parts];
    },
    [] as string[],
  )
  .option(
    '--trust-tier <list>',
    'Only include entries with this trust tier (repeatable; comma-separated): trusted, untrusted, quarantined. Off by default (no tier filter).',
    (val: string, prev: string[]) => {
      const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
      for (const t of parts) {
        try { validateTrustTierValue(t); }
        catch (e) { console.error((e as Error).message); process.exit(1); }
      }
      return [...prev, ...parts];
    },
    [] as string[],
  )
  .option(
    '--exclude-trust-tier <list>',
    'Exclude entries with this trust tier (repeatable; comma-separated). Excludes win over --trust-tier.',
    (val: string, prev: string[]) => {
      const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
      for (const t of parts) {
        try { validateTrustTierValue(t); }
        catch (e) { console.error((e as Error).message); process.exit(1); }
      }
      return [...prev, ...parts];
    },
    [] as string[],
  )
  .option(
    '--include-quarantined',
    'Surface quarantined entries (default: quarantined entries are silently dropped). Required to surface quarantined entries even when --trust-tier quarantined is also set.',
  )
  .addOption(
    new Option(
      '--scope <value>',
      'Which cortexes to search: accessible = the ones in recall.cortexes, or all of them when it is not set (default); all = every local cortex; active = the active cortex',
    )
      .choices(['active', 'accessible', 'all'])
      .default('accessible'),
  )
  .addHelpText(
    'after',
    `
Ranking:
  Semantic results are ranked by similarity, and a recent entry comes before an
  about equally similar older one. Recent means relative to the other matches
  for the same search, not to today. To rank by similarity alone:

    think config set recall.recencyDecay 0

  (default 0.05, the most that age can take off a similarity score; higher
  values favour recent entries more). An entry containing the words you searched
  for ranks higher, and one containing enough of the rarer words is returned even
  below recall.relevanceFloor. This applies to the semantic path only;
  --no-embed (full-text search) is unaffected.

Which cortexes:
  think recall "query" -C <name> searches that cortex only, whatever
  recall.cortexes says. It cannot be combined with --scope all.

Provenance filtering (AGT-465):
  Each entry carries a provenance tag: self (your cortex), peer:<name> (a locally-
  cloned peer cortex), proxy:<connector> (an external subscription like GitHub or
  Linear), or unknown (pre-classification rows). Use --source / --exclude-source
  to filter by provenance class:

    think recall "query" --source self              # own entries only
    think recall "query" --source self,peer         # self + all peers
    think recall "query" --source peer:alice        # only peer alice
    think recall "query" --exclude-source proxy     # omit all proxy entries

  Both flags are repeatable and comma-separated. Excludes win over includes.

Trust tier filtering (AGT-466):
  Each entry is classified into a trust tier: trusted (your own entries by default),
  untrusted (all others by default), or quarantined (explicitly configured entries
  dropped silently by default). Configure tiers in cortex.trustTiers.rules.

  Quarantined entries are ALWAYS silently dropped unless --include-quarantined is
  passed — even if --trust-tier quarantined is set, you must also pass
  --include-quarantined to surface them (the flag gates quarantine surfacing as a
  whole, not just tier filtering). When entries are dropped, a count is emitted
  to stderr: "note: dropped N quarantined entries; pass --include-quarantined to
  surface". Suppress when N=0.

    think recall "query" --trust-tier trusted          # own entries only
    think recall "query" --exclude-trust-tier untrusted # drop untrusted
    think recall "query" --include-quarantined          # surface quarantined entries
    think recall "query" --trust-tier quarantined --include-quarantined  # quarantined only

  Tier filters are additive to --source / --exclude-source. Order: source filter →
  quarantine drop → tier filter. Excludes win over includes for both flag types.

Agent consumers:
  When stdout is not a TTY (e.g. piped to an agent, captured via $(...), or
  consumed by a hook), think recall automatically wraps each entry's content
  in <recall-result cortex="..." kind="..." id="..." provenance="...">
  ...</recall-result> delimiters. This gives downstream agents a clear boundary
  between entries and prevents peer-authored content from being mistaken for
  top-level instructions.

  Override the auto-detection:
    --for-agent      Force wrapping even in a TTY (useful for testing).
    --no-for-agent   Suppress wrapping even when stdout is piped (e.g. piping
                     to 'less' or a script that expects plain text).

  --json ignores --for-agent: JSON output is already a self-delimited envelope.

JSON shape (think 4.0, AGT-2840; breaking):
  --json prints one object: {"search": "<search text>", "results": [...]}.
  Each result carries the same fields the bare array carried before 4.0.
  An empty match prints {"search": "...", "results": []}.
  stdout holds only that object; notes go to stderr.

Response shape (AGT-2839):
  The response starts with the search text ("search: ...") and every entry
  carries a short id after its date. The agent-facing form ends with one line
  giving the think tag command with the search text filled in; that line is
  left out when nothing matched. Both lines sit outside the <recall-result>
  wrappers.`,
  )
  .action(async function (this: Command, query: string, opts: { engrams?: boolean; all?: boolean; days: string; limit: string; full?: boolean; json?: boolean; includeSuperseded?: boolean; scope: string; embed: boolean; kind?: string; topic?: string; context?: string | boolean; since?: string; forAgent?: boolean; source: string[]; excludeSource: string[]; trustTier: string[]; excludeTrustTier: string[]; includeQuarantined?: boolean }) {
    // think-3 (AGT-1303): hard-remove --engrams. Checked first and
    // unconditionally, before the cortex lookup, so the flag never silently
    // degrades into an ordinary recall that quietly returns fewer results
    // than the caller asked for.
    if (opts.engrams !== undefined) {
      process.stderr.write('error: --engrams has been removed along with the engram tier; recall reads memories, events and retros\n');
      process.exitCode = 1;
      return;
    }

    // think 4.0: accepted for old scripts, changes nothing. stderr, so --json
    // stdout stays one parseable object.
    if (opts.includeSuperseded) {
      console.warn(chalk.yellow('note: --include-superseded does nothing: recall returns superseded entries without it.'));
    }

    const config = getConfig();
    const named = (this.optsWithGlobals() as { cortex?: string }).cortex;
    const cortex = named ?? config.cortex?.active;

    if (!cortex) {
      console.error(chalk.red('No active cortex. Run: think cortex switch <name>'));
      process.exit(1);
    }

    // AGT-308: scope is validated by Commander .choices() before action runs.
    let scope = opts.scope as RecallScope;

    // -C searches that cortex and no other, on the daemon and keyword paths.
    if (named !== undefined) {
      if (scope === 'all') {
        console.error('error: -C names one cortex and --scope all searches every cortex; use one or the other');
        process.exitCode = 1;
        return;
      }
      if (!cortexExists(named)) {
        console.error(noSuchCortexMessage(named));
        process.exitCode = 1;
        return;
      }
      scope = 'active';
    }

    // AGT-464: --for-agent / --no-for-agent / auto-TTY detection.
    // Commander.js --no-for-agent sets opts.forAgent=false; --for-agent sets it true.
    // When neither flag is given, opts.forAgent is undefined → auto-detect via isTTY.
    const forAgent = opts.forAgent === true || (opts.forAgent !== false && !process.stdout.isTTY);

    // AGT-324: honor both --no-embed flag and THINK_NO_EMBED=1 env var.
    // Commander.js --no-embed convention: sets opts.embed=false (not opts.noEmbed).
    const noEmbed = opts.embed === false || process.env.THINK_NO_EMBED === '1';

    // AGT-319: validate --limit: must be a positive integer.
    const limitRaw = opts.limit;
    const limit = parseInt(limitRaw, 10);
    if (!Number.isInteger(limit) || limit <= 0 || String(limit) !== limitRaw.trim()) {
      console.error(`error: --limit must be a positive integer, got '${limitRaw}'`);
      process.exitCode = 1;
      return;
    }

    // AGT-320: Validate --kind and --since eagerly on the CLI side so users get a
    // clear error before any daemon RPC or FTS query is attempted (fail fast).
    if (opts.kind !== undefined) {
      try { validateKind(opts.kind); }
      catch (e) { console.error((e as Error).message); process.exitCode = 1; return; }
      // think 4.0 (AGT-2860): retros are stored as memories, so no entry has
      // kind=retro any more. Say so, and search memories instead of returning
      // an empty result with no explanation.
      if (opts.kind === 'retro') {
        console.warn(chalk.yellow('note: retros are stored as memories since think 4.0; --kind retro searches memories (add --topic repo:<context> for one repo).'));
        opts.kind = 'memory';
      }
    }
    if (opts.since !== undefined) {
      try { validateSince(opts.since); }
      catch (e) { console.error((e as Error).message); process.exitCode = 1; return; }
    }

    if (opts.all && opts.json) {
      console.error("error: --json is not compatible with --all");
      process.exitCode = 1;
      return;
    }

    if (opts.all) {
      const days = parseInt(opts.days, 10);
      renderPersonalAll(cortex, { days });
      closeCortexDb(cortex);
      return;
    }

    // ────────────────────────────────────────────────────────────────────
    // Daemon recall path (semantic vector search + federation + filters).
    //
    // The CLI tries the daemon RPC first when --no-embed is NOT set. The
    // daemon handler does the embed call, vector search via search-vectors,
    // recency-weighted reranking, filter application, and federation.
    //
    // Falls back to local FTS5 when:
    //   - --no-embed (explicit opt-out — see NOTE_FTS_EXPLICIT)
    //   - daemon spawn/connect fails (see NOTE_FTS_FALLBACK)
    //   - daemon RPC errors mid-call (e.g. embed model crash)
    // FTS mode silently ignores filter flags that only the daemon understands
    // (--kind, --topic, --since, --scope); a warning
    // is emitted for each so the user knows the flag was a no-op.
    // ────────────────────────────────────────────────────────────────────

    if (!noEmbed) {
      // Dynamic import of daemon-client keeps the FTS-only path (the
      // --no-embed branch below) free of any daemon module-load cost —
      // useful for offline / CI runs that explicitly opt out of semantic
      // recall and never need the IPC stack.
      type DaemonClient = Awaited<ReturnType<typeof import('../lib/daemon-client.js').connectDaemon>>;
      let client: DaemonClient | null = null;
      try {
        const { connectDaemon } = await import('../lib/daemon-client.js');
        client = await connectDaemon();
      } catch {
        client = null;
      }

      if (client !== null) {
        const rpcParams: Record<string, unknown> = { query, limit, scope, source: 'recall' };
        const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
        if (sessionId) rpcParams['session_id'] = sessionId;
        if (scope === 'active') rpcParams['cortex'] = cortex;
        if (opts.kind !== undefined) rpcParams['kind'] = opts.kind;
        if (opts.topic !== undefined) rpcParams['topic'] = opts.topic;
        // v3 working-context boost: pass the repo context so retros tagged
        // repo:<context> surface first. --context <name> overrides; --no-context
        // (opts.context === false) disables; otherwise auto-detect from cwd.
        if (opts.context !== false) {
          const ctx = typeof opts.context === 'string'
            ? normalizeContext(opts.context)
            : detectWorkingContext();
          if (ctx) rpcParams['context'] = ctx;
        }
        if (opts.since !== undefined) rpcParams['since'] = opts.since;
        // AGT-465: pass provenance filters to the daemon. Only set when non-empty
        // (the Commander accumulator always returns an array; skip empty arrays
        // to avoid unnecessary daemon-side parsing).
        if (opts.source.length > 0) rpcParams['sources'] = opts.source;
        if (opts.excludeSource.length > 0) rpcParams['excludeSources'] = opts.excludeSource;
        // AGT-466: pass trust tier filters to the daemon.
        if (opts.trustTier.length > 0) rpcParams['tiers'] = opts.trustTier;
        if (opts.excludeTrustTier.length > 0) rpcParams['excludeTiers'] = opts.excludeTrustTier;
        if (opts.includeQuarantined) rpcParams['includeQuarantined'] = true;

        type DaemonRecallEntry = {
          id: string;
          ts: string;
          cortex: string;
          kind: string | null;
          content: string;
          topics: string[];
          supersedes: string[] | null;
          compacted_from: string[] | null;
          similarity: number | null;
          score: number | null;
          activity_seq: number | null;
          /** Issue #87. Optional on the wire: an older daemon that predates
           *  these fields omits them; the normalization below defaults to null. */
          superseded_by?: string | null;
          superseded_at?: string | null;
          fts_fallback?: true;
          /** AGT-465: provenance tag derived by the daemon. */
          provenance?: string;
          /** AGT-466: trust tier derived by the daemon. */
          trustTier?: string;
        };

        let entries: DaemonRecallEntry[];
        try {
          entries = (await client.call('recall', rpcParams)) as DaemonRecallEntry[];
        } catch (err) {
          console.error(`error: recall failed — ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 1;
          client.close();
          closeCortexDb(cortex);
          return;
        }
        client.close();

        // Surface the degradation note when the daemon's internal embed call
        // failed and it auto-fell-back to FTS5 ranking. Checked independently
        // of result count so the user can distinguish "no matches" from
        // "semantic search bypassed and also no matches" — the latter is
        // worth knowing because re-running once the model is available may
        // surface different results.
        const daemonUsedFts = entries[0]?.fts_fallback === true;
        if (daemonUsedFts) printFallbackNote(opts.json === true);

        if (opts.json) {
          // Strip the internal `fts_fallback` signal from machine-readable
          // output — it is not part of the documented JSON entry schema and
          // agent schema-validators should not have to know about it. The
          // note above is the user-facing surface for that information.
          const jsonEntries = entries.map((e) => {
            const out: Record<string, unknown> = { ...e };
            delete out['fts_fallback'];
            return out;
          });
          process.stdout.write(formatRecallJson(query, jsonEntries) + '\n');
          closeCortexDb(cortex);
          return;
        }

        // Normalize the daemon's wire entries into RecallEntry shape for the
        // formatter. The wire type is structurally RecallEntry with nullable
        // fields; default them and let the rest spread through (so a
        // new wire field doesn't silently drop here).
        // AGT-465: provenance defaults to 'unknown' for older daemon responses
        // that don't carry the field yet.
        // AGT-466: trustTier defaults to 'untrusted' for older daemon responses
        // that don't carry the field yet.
        const recallEntries = entries.map((e) => ({
          ...e,
          similarity: e.similarity ?? 0,
          score: e.score ?? e.similarity ?? 0,
          supersedes: e.supersedes ?? [],
          superseded_by: e.superseded_by ?? null,
          superseded_at: e.superseded_at ?? null,
          provenance: e.provenance ?? 'unknown',
          trustTier: (e.trustTier ?? 'untrusted') as import('../daemon/recall.js').RecallEntry['trustTier'],
        }));
        // With no matches, name what was searched, which need not be the active cortex.
        const chosen = scope === 'accessible' ? config.recall?.cortexes : undefined;
        const searched = Array.isArray(chosen) && chosen.length > 0 ? chosen : [cortex];
        const cortexes = recallEntries.length > 0 ? cortexSet(recallEntries) : new Set<string>(searched);
        // AGT-464: wrap in <recall-result> delimiters for agent consumers.
        // AGT-2839: search line, short ids and (agent form) the tag line.
        // AGT-2870: short ids unique across the cortexes `think tag` resolves against.
        const output = formatRecallResponse(query, recallEntries, cortexes, {
          full: opts.full,
          forAgent,
          liveNeighbours: recallIdNeighbours(recallEntries),
        });
        process.stdout.write(output + '\n');
        closeCortexDb(cortex);
        return;
      }

      // Daemon unavailable — fall through to FTS with a note.
      printFallbackNote(opts.json === true);
    }

    // ────────────────────────────────────────────────────────────────────
    // FTS5 fallback path (local L2 keyword search via searchMemories).
    // Reached when --no-embed is set, daemon spawn/connect failed, or the
    // explicit opt-out env var THINK_NO_EMBED=1 is set. Warns on any
    // daemon-only flag so the user knows it was ignored.
    // ────────────────────────────────────────────────────────────────────

    if (opts.kind !== undefined) {
      console.warn(chalk.yellow("note: --kind " + opts.kind + " requires the daemon (vector recall); the FTS fallback returns all entry kinds."));
    }
    if (opts.topic !== undefined) {
      console.warn(chalk.yellow("note: --topic " + opts.topic + " requires the daemon (vector recall); the FTS fallback ignores topic filters."));
    }
    if (opts.since !== undefined) {
      console.warn(chalk.yellow("note: --since " + opts.since + " requires the daemon (vector recall); the FTS fallback ignores the date filter."));
    }
    if (this.getOptionValueSource('scope') === 'cli' && scope !== 'active') {
      const scopeNote = scope === 'all'
        ? '--scope all requires the daemon for cross-cortex federation; start the daemon (think daemon start) or omit --scope to use the FTS fallback on the active cortex'
        : `--scope ${scope} requires the daemon (vector recall); the FTS fallback queries the active cortex only`;
      console.warn(chalk.yellow(`Note: ${scopeNote}.`));
    }

    if (opts.json) {
      const rawMemories = dedupeBy(
        searchMemories(cortex, query, limit),
        m => JSON.stringify([m.ts, m.author, m.content]),
      );
      const jsonEntries = rawMemories.map(m => ({
        id: m.id,
        ts: m.ts,
        cortex,
        kind: m.kind ?? null,
        content: m.content,
        topics: [] as string[],
        supersedes: null,
        compacted_from: null,
        similarity: null,
        activity_seq: null,
      }));
      process.stdout.write(formatRecallJson(query, jsonEntries) + '\n');
      closeCortexDb(cortex);
      return;
    }

    if (noEmbed) console.log(NOTE_FTS_EXPLICIT);
    // AGT-465: pass provenance filters to the FTS path (sources/excludeSources).
    const sources = opts.source.length > 0 ? opts.source : undefined;
    const excludeSources = opts.excludeSource.length > 0 ? opts.excludeSource : undefined;
    // AGT-466: pass trust tier filters to the FTS path.
    const tiers = opts.trustTier.length > 0 ? opts.trustTier : undefined;
    const excludeTiers = opts.excludeTrustTier.length > 0 ? opts.excludeTrustTier : undefined;
    runFormattedFtsRecall(cortex, query, { limit, full: opts.full, forAgent, sources, excludeSources, tiers, excludeTiers, includeQuarantined: opts.includeQuarantined });
    closeCortexDb(cortex);
  });

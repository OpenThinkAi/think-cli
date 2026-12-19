/**
 * Pure formatting for `think recall` default output — AGT-318.
 *
 * Input:  RecallEntry[] + FormatOptions
 * Output: string (ready to print to stdout)
 *
 * Conventions (product-reviewer prose style):
 *   - Lowercase `note:` prefix for informational lines.
 *   - Section separators use `─` (U+2500).
 *   - No novel glyphs beyond the established set.
 *   - Content is put on one line, and truncated at 200 Unicode scalar values
 *     (2,000 for an agent) with `…` appended when truncated.
 *   - Groups are sorted in fixed order: retro → event → memory.
 *   - Per-entry cortex tag omitted when all results come from a single cortex.
 */

import type { RecallEntry } from '../daemon/recall.js';

// Fixed group order per AC2: durable wisdom (retros) first, then events,
// then memories.
const KIND_ORDER: string[] = ['retro', 'event', 'memory'];

// Default maximum entries returned by recall (AC1).
export const DEFAULT_RECALL_LIMIT = 8;

// Default truncation length in Unicode scalar values (AC3).
const CONTENT_TRUNCATE_CHARS = 200;

/**
 * Truncation length for agents. A person skims headlines; an agent has only
 * what it is handed, and a memory that tells a whole story says little in its
 * first 200 characters. Eight memories at this length are about 4,000 tokens.
 * The same bound as `think about` (ABOUT_CONTENT_MAX_CHARS).
 */
const AGENT_CONTENT_TRUNCATE_CHARS = 2_000;

/** Put text on one line. `wrapForAgent` ends an entry's envelope at the line's end. */
function oneLine(text: string): string {
  return text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ');
}

export interface FormatOptions {
  /**
   * When true, do not truncate content. This lifts the 200-char truncation
   * imposed in default mode (--full CLI flag, AC5).
   */
  full?: boolean;
  /** The reader is an agent: show up to 2,000 characters of each entry instead of 200. */
  forAgent?: boolean;
  /**
   * AGT-2839: when true, each entry line carries the entry's short id right
   * after the date (`YYYY-MM-DD  <short id>  [kind]  …`) so a reader can name
   * the memory to `think tag`. `think recall` sets this; callers that format without ids leave it off.
   */
  showIds?: boolean;
  /**
   * AGT-2870: for each entry id, the live memory ids next to it in id order
   * across every cortex `think tag` resolves against. Short ids are lengthened
   * until none of these shares the prefix either, so `think tag` never finds a
   * printed id ambiguous. Without it, ids are unique within the result set only.
   */
  liveNeighbours?: ReadonlyMap<string, readonly string[]>;
}

// AGT-2839: minimum length of a displayed short id. Ids are 36-character
// UUIDs; `think tag` accepts a shortened id that matches one memory.
const SHORT_ID_MIN = 8;
// A short id never grows past a full UUID.
const SHORT_ID_MAX = 36;
// The short id is printed OUTSIDE the <recall-result> envelope, in the part of
// the line that is think's own text, while an id can come from a peer cortex.
// Only ids made of UUID characters are shown; anything else prints this
// placeholder (the full id still reaches agents, attribute-escaped, inside
// the envelope).
const SAFE_ID = /^[0-9A-Za-z-]+$/;
const UNSAFE_ID_PLACEHOLDER = '?';

/**
 * Short id for every entry: the id's first eight characters, lengthened
 * (git-style, up to 36) until no other entry in the same result set shares
 * the prefix, and (AGT-2870) no other live memory in `liveNeighbours` shares
 * it as given or lower-cased, the two ways `think tag` looks it up. Entries
 * that share a full id (the same memory) share a short id. An id with
 * characters outside `[0-9A-Za-z-]` gets `?`.
 */
export function shortIds(
  entries: RecallEntry[],
  liveNeighbours?: ReadonlyMap<string, readonly string[]>,
): Map<string, string> {
  const ids = [...new Set(entries.map(e => e.id))];
  const out = new Map<string, string>();
  for (const id of ids) {
    if (!SAFE_ID.test(id)) {
      out.set(id, UNSAFE_ID_PLACEHOLDER);
      continue;
    }
    const max = Math.min(SHORT_ID_MAX, id.length);
    let len = Math.min(SHORT_ID_MIN, max);
    const others = [...ids, ...(liveNeighbours?.get(id) ?? [])].filter(other => other !== id);
    const clashes = (prefix: string): boolean =>
      others.some(other => other.startsWith(prefix) || other.startsWith(prefix.toLowerCase()));
    while (len < max && clashes(id.slice(0, len))) {
      len++;
    }
    out.set(id, id.slice(0, len));
  }
  return out;
}

/**
 * Truncate text to at most maxChars Unicode scalar values.
 * Uses the Unicode-aware spread to correctly handle multi-byte glyphs
 * (emoji, CJK, etc.) so the limit is applied in characters, not bytes.
 * Returns the original string if it is already short enough.
 */
export function truncateUnicode(text: string, maxChars: number): string {
  // Fast path: code-unit count is always >= scalar count, so a short code-unit
  // count proves the scalar count is also short — safe to return early.
  if (text.length <= maxChars) return text;
  // Spread splits by Unicode code point, not UTF-16 code unit.
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  return chars.slice(0, maxChars).join('') + '…';
}

/**
 * Format an ISO timestamp to a short date string: YYYY-MM-DD.
 */
function formatDate(ts: string): string {
  return ts.slice(0, 10);
}

/**
 * Normalize null kind (pre-v3 rows with no kind tag) to 'memory'.
 * These are the legacy v2 rows and render as memories.
 */
function normalizeKind(kind: string | null): string {
  return kind ?? 'memory';
}

/**
 * Pluralize a kind label for section headers.
 * Uses explicit rules for known kinds; falls back to adding s for unknowns.
 */
function pluralKind(kind: string): string {
  if (kind === 'memory') return 'memories';
  return kind + 's';
}

/**
 * Format a think recall result set as a human-and-agent-readable string.
 *
 * @param entries  Results from the recall RPC, already ranked and limited.
 *                 The formatter does NOT apply the 8-entry default cap —
 *                 callers must pass the already-truncated list.
 * @param cortexes Set of cortex names present in entries. Pre-computed by
 *                 the caller to avoid iterating twice for the single-cortex
 *                 check.
 * @param opts     Formatting options.
 * @returns        Formatted string for stdout.
 */
export function formatRecallOutput(
  entries: RecallEntry[],
  cortexes: ReadonlySet<string>,
  opts: FormatOptions = {},
): string {
  if (entries.length === 0) {
    const cortexList = [...cortexes].sort().join(', ');
    return `note: no entries matched in ${cortexList}`;
  }

  const multiCortex = cortexes.size > 1;
  const lines: string[] = [];
  const sids = opts.showIds ? shortIds(entries, opts.liveNeighbours) : null;

  // Group entries by kind, preserving rank order within each group.
  const groups = new Map<string, RecallEntry[]>();
  for (const entry of entries) {
    const k = normalizeKind(entry.kind);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(entry);
  }

  // Emit groups in fixed order; emit any unknown kinds after the known ones.
  const knownKinds = KIND_ORDER.filter(k => groups.has(k));
  const unknownKinds = [...groups.keys()].filter(k => !KIND_ORDER.includes(k)).sort();
  const orderedKinds = [...knownKinds, ...unknownKinds];

  for (let gi = 0; gi < orderedKinds.length; gi++) {
    const kind = orderedKinds[gi];
    const groupEntries = groups.get(kind)!;
    const count = groupEntries.length;

    lines.push(`── ${pluralKind(kind)} (${count}) ──`);

    for (const entry of groupEntries) {
      // AGT-2839: the short id rides with the date so every line keeps the
      // same `date  [kind]  …` shape after it.
      const date = sids ? `${formatDate(entry.ts)}  ${sids.get(entry.id)}` : formatDate(entry.ts);
      const content = opts.full
        ? (opts.forAgent ? oneLine(entry.content) : entry.content)
        : truncateUnicode(oneLine(entry.content), opts.forAgent ? AGENT_CONTENT_TRUNCATE_CHARS : CONTENT_TRUNCATE_CHARS);

      // For an agent each entry occupies exactly ONE line (`oneLine` above); only
      // `--full` read by a person keeps a memory's line breaks. wrapForAgent depends on this invariant to find and
      // wrap content via a forward-scanning cursor; don't change this without
      // updating wrapForAgent accordingly.
      //
      // AGT-465: provenance bracket added as a third tag segment ONLY when it
      // carries useful information:
      //   - In single-cortex mode, "[self]" is suppressed (every result is self —
      //     noise). Non-self values (peer:*, proxy:*, unknown) are always shown.
      //   - In multi-cortex mode, the bracket is always shown because the result
      //     set can mix self / peer / proxy from different cortexes.
      // This is a product-reviewer decision to avoid breaking the output format
      // for the common single-user, single-cortex case.
      const prov = entry.provenance ?? 'unknown';
      const showProv = multiCortex || prov !== 'self';

      // AGT-466: trust tier bracket rendered ONLY when the tier is `quarantined`
      // (the most salient case — content that was explicitly excluded by config
      // and is now being surfaced via --include-quarantined). `untrusted` is NOT
      // rendered by default: showing `[trust:untrusted]` on every peer/proxy entry
      // would break all existing user output (v1 conservative choice per the
      // approved plan "skip rendering entirely in v1" option). `trusted` is always
      // silent. The `trust="..."` attribute IS always emitted on the <recall-result>
      // envelope in --for-agent mode (additive, backward-compatible wire format).
      const tier = entry.trustTier ?? 'untrusted';
      const showTier = tier === 'quarantined'; // only quarantined surfaces visibly

      if (multiCortex) {
        if (showProv && showTier) {
          lines.push(`${date}  [${entry.cortex}/${kind}]  [${prov}]  [trust:${tier}]  ${content}`);
        } else if (showProv) {
          lines.push(`${date}  [${entry.cortex}/${kind}]  [${prov}]  ${content}`);
        } else if (showTier) {
          lines.push(`${date}  [${entry.cortex}/${kind}]  [trust:${tier}]  ${content}`);
        } else {
          lines.push(`${date}  [${entry.cortex}/${kind}]  ${content}`);
        }
      } else {
        if (showProv && showTier) {
          lines.push(`${date}  [${kind}]  [${prov}]  [trust:${tier}]  ${content}`);
        } else if (showProv) {
          lines.push(`${date}  [${kind}]  [${prov}]  ${content}`);
        } else if (showTier) {
          lines.push(`${date}  [${kind}]  [trust:${tier}]  ${content}`);
        } else {
          lines.push(`${date}  [${kind}]  ${content}`);
        }
      }
    }

    if (gi < orderedKinds.length - 1) {
      lines.push('');
    }
  }

  return lines.join('\n');
}

/**
 * Build the cortex set from a list of recall entries.
 * Exported so the CLI action can compute it once and pass it to formatRecallOutput.
 */
export function cortexSet(entries: RecallEntry[]): Set<string> {
  return new Set(entries.map(e => e.cortex).filter(Boolean));
}

// ---------------------------------------------------------------------------
// Agent-consumption wrapping — AGT-464
// ---------------------------------------------------------------------------

/**
 * Escape literal `<recall-result` / `</recall-result` substrings in content
 * so peer-authored text cannot break out of the `<recall-result>` envelope.
 *
 * Uses case-insensitive matching, mirroring wrapData()'s `<\/?data` regex
 * in src/lib/sanitize.ts. The opening half of the tag is sufficient: escaping
 * `<recall-result` covers both the open tag (`<recall-result ...>`) and the
 * close tag (`</recall-result>`) because the close tag starts with `</recall-result`.
 */
export function escapeRecallDelimiters(content: string): string {
  // Capture the `<` and everything after it so we can replace just the `<`
  // with `&lt;`, preserving the original casing of the tag name and slash.
  return content.replace(/<(\/?)recall-result/gi, (match) => `&lt;${match.slice(1)}`);
}

/**
 * HTML-escape a string for use in an XML attribute value (double-quoted).
 * Escapes `"` → `&quot;` and `<` → `&lt;`.
 */
export function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * Wrap each entry's content in `<recall-result>` delimiters for agent consumers.
 *
 * Preserves the human-readable group headers (e.g. `── retros (3) ──`) and
 * the per-entry date/kind prefix line OUTSIDE the wrap so the format degrades
 * gracefully when a consuming agent ignores the tags.
 *
 * Each entry in `formatted` is matched by scanning `entries` in order (same
 * order the formatter produces them). The wrap is applied only to the content
 * fragment — the `YYYY-MM-DD  [kind]  ` prefix remains outside the tag so the
 * existing human-readable structure is preserved.
 *
 * Attribute values are HTML-escaped (`&quot;` for `"`, `&lt;` for `<`) so a
 * peer-authored cortex name or entry ID cannot break out of the attribute
 * context.
 *
 * @param formatted  Output of formatRecallOutput() — the full formatted string.
 * @param entries    The same RecallEntry[] that was passed to formatRecallOutput().
 * @param liveNeighbours  The same `liveNeighbours` the formatter had, so the
 *                   id-bearing prefixes are recomputed identically.
 * @returns          The formatted string with each entry's content body wrapped.
 */
export function wrapForAgent(
  formatted: string,
  entries: RecallEntry[],
  liveNeighbours?: ReadonlyMap<string, readonly string[]>,
): string {
  if (entries.length === 0) return formatted;

  // The formatter always emits one line per entry in the shape:
  //   `${date}  [${kind}]  ${content}` (single-cortex)
  //   `${date}  [${cortex}/${kind}]  ${content}` (multi-cortex)
  // Entries are emitted in the same order as they appear in the `entries` array.
  //
  // Correctness invariant: two entries MAY share the same (date, kind, cortex)
  // — e.g. two memories captured on the same day from the same cortex. To avoid
  // the first occurrence being matched twice (and the second entry's line never
  // wrapped), we track a forward-only `searchFrom` cursor that advances past each
  // match. This ensures the Nth entry finds the Nth occurrence of its prefix, even
  // when multiple entries share the same prefix string.
  //
  // NOTE: wrapping replaces only the content portion of a line (from after the
  // prefix to the next `\n` or end-of-string). This relies on content being
  // single-line, which the formatter guarantees with `oneLine`: without it, the
  // rest of a multi-line memory would sit outside the envelope.

  let result = formatted;
  // `searchFrom` is a cursor that advances past each processed entry line so
  // duplicate prefixes find the correct (next) occurrence rather than the first.
  let searchFrom = 0;
  // AGT-2839: the formatter may have put a short id after the date
  // (showIds). Recompute the same ids and try the id-bearing prefixes first.
  const sids = shortIds(entries, liveNeighbours);

  for (const entry of entries) {
    const day = entry.ts.slice(0, 10);
    const kind = entry.kind ?? 'memory';
    // The cortex field is always set for entries returned by the daemon/FTS paths.
    const cortexRaw = entry.cortex ?? '';
    // AGT-465: provenance defaults to 'unknown' for entries without the field
    // (e.g., wire entries from an older daemon version).
    const provRaw = entry.provenance ?? 'unknown';

    // AGT-465: provenance bracket visibility mirrors formatRecallOutput exactly.
    // formatRecallOutput rule: showProv = multiCortex || prov !== 'self'
    // wrapForAgent doesn't know which mode the formatter used, but it doesn't
    // need to: it tries both prefix forms and takes whichever one matches.
    // So each prefix is built to match its respective formatter variant:
    //   - prefixSingle: shown when prov != 'self' (single-cortex suppress rule)
    //   - prefixMulti:  always shown (multi-cortex always shows provenance)
    const showProvSingle = provRaw !== 'self';

    // AGT-466: trust tier bracket visibility mirrors formatRecallOutput exactly.
    // Only `quarantined` emits a [trust:<tier>] bracket in human output (v1 conservative).
    const tierRaw = entry.trustTier ?? 'untrusted';
    const showTier = tierRaw === 'quarantined';

    // Build both candidate prefixes; the formatter uses single-cortex form when
    // all entries share one cortex, multi-cortex form otherwise.
    const prefixesFor = (date: string): [string, string] => [
      showProvSingle
        ? (showTier ? `${date}  [${kind}]  [${provRaw}]  [trust:${tierRaw}]  ` : `${date}  [${kind}]  [${provRaw}]  `)
        : (showTier ? `${date}  [${kind}]  [trust:${tierRaw}]  ` : `${date}  [${kind}]  `),
      // Multi-cortex: check prov + tier combinations — mirrors the 4-way branch in formatRecallOutput.
      // Multi-cortex always shows provenance (showProv = true when multiCortex).
      showTier
        ? `${date}  [${cortexRaw}/${kind}]  [${provRaw}]  [trust:${tierRaw}]  `
        : `${date}  [${cortexRaw}/${kind}]  [${provRaw}]  `,
    ];
    // Find the next occurrence of this entry's prefix starting at searchFrom.
    // Order: id-bearing single, id-bearing multi, then the plain forms
    // (callers that format without ids).
    const candidates = [...prefixesFor(`${day}  ${sids.get(entry.id)}`), ...prefixesFor(day)];
    let idx = -1;
    let prefix = '';
    for (const c of candidates) {
      idx = result.indexOf(c, searchFrom);
      if (idx !== -1) { prefix = c; break; }
    }
    if (idx === -1) continue; // entry line not found — skip silently

    const contentStart = idx + prefix.length;
    const lineEnd = result.indexOf('\n', contentStart);
    const rawContent = lineEnd === -1
      ? result.slice(contentStart)
      : result.slice(contentStart, lineEnd);

    const escaped    = escapeRecallDelimiters(rawContent);
    const cortexAttr = escapeAttr(cortexRaw);
    const kindAttr   = escapeAttr(kind);
    const idAttr     = escapeAttr(entry.id);
    // AGT-465: add provenance attribute to the envelope tag.
    const provAttr   = escapeAttr(provRaw);
    // AGT-466: add trust tier attribute to the envelope tag.
    const trustAttr  = escapeAttr(tierRaw);
    // Issue #87: mark superseded entries (think 4.0 returns them like any
    // other) so a replaced record is distinguishable from a current one.
    const supersededAttr = entry.superseded_by
      ? ` superseded_by="${escapeAttr(entry.superseded_by)}"`
      : '';
    const wrapped    = `<recall-result cortex="${cortexAttr}" kind="${kindAttr}" id="${idAttr}" provenance="${provAttr}" trust="${trustAttr}"${supersededAttr}>${escaped}</recall-result>`;

    result = result.slice(0, contentStart) + wrapped + (lineEnd === -1 ? '' : result.slice(lineEnd));

    // Advance the cursor past the end of the line we just processed (in the
    // updated `result`). The wrapped replacement is longer than `rawContent`
    // but we only need to advance past the current `idx` so later entries
    // with the same prefix find the *next* occurrence, not this one again.
    searchFrom = contentStart + wrapped.length;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Recall response — AGT-2839
// ---------------------------------------------------------------------------

/**
 * Quote a search text so it pastes back into a shell as one argument.
 * Plain text gets double quotes (the readable form). Text a double-quoted
 * string would expand (`"`, `$`, backtick, backslash, `!`) gets single quotes.
 * Text with control characters (a newline, say) gets `$'…'` quoting so the
 * command stays on one line.
 */
export function quoteSearchText(text: string): string {
  if (/[\x00-\x1f\x7f]/.test(text)) {
    const body = text.replace(/[\\'\x00-\x1f\x7f]/g, (ch) => {
      if (ch === '\\') return '\\\\';
      if (ch === "'") return "\\'";
      if (ch === '\n') return '\\n';
      if (ch === '\t') return '\\t';
      if (ch === '\r') return '\\r';
      return '\\x' + ch.charCodeAt(0).toString(16).padStart(2, '0');
    });
    return `$'${body}'`;
  }
  if (!/["$`\\!]/.test(text)) return `"${text}"`;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * How a recall response is read back: `cli` for `think recall` (search text
 * quoted for a shell, tag line naming `think tag`), `mcp` for the
 * `think_recall` tool (search text as a JSON string, tag line naming the
 * `think_tag` tool, whose arguments are JSON).
 */
export type RecallResponseVia = 'cli' | 'mcp';

/** The search text quoted the way the reader passes it back. */
function quoteFor(query: string, via: RecallResponseVia): string {
  return via === 'mcp' ? JSON.stringify(query) : quoteSearchText(query);
}

/** First line of every recall response: the search text it answers. */
function formatSearchLine(query: string, via: RecallResponseVia): string {
  return `search: ${quoteFor(query, via)}`;
}

/**
 * Last line of an agent-facing recall response with results: the `think tag`
 * command with the search text filled in. The ids are left for the agent to
 * choose — only the memories that had real value get tagged, not every one
 * recall returned.
 */
function formatTagLine(query: string, via: RecallResponseVia): string {
  if (via === 'mcp') {
    return `tag the memories that had real value: call think_tag with search ${quoteFor(query, via)} and their ids`;
  }
  // A search that starts with a dash reads as an option without the separator.
  const separator = query.startsWith('-') ? '-- ' : '';
  return `tag the memories that had real value: think tag ${separator}${quoteSearchText(query)} <id>...`;
}

/**
 * The whole `think recall` response (daemon and keyword-search paths alike):
 *
 *   search: "<search text>"
 *
 *   <formatRecallOutput body, with short ids; wrapped when forAgent>
 *
 *   tag the memories that had real value: think tag "<search text>" <id>...
 *
 * The search line and the tag line are think's own text and sit outside the
 * `<recall-result>` wrappers that mark memory text as untrusted. The tag line
 * appears only in the agent-facing form and only when there are results.
 * `opts.liveNeighbours` (AGT-2870) makes every short id unique across the
 * cortexes `think tag` resolves against; see `recallIdNeighbours`.
 * `opts.via` (AGT-2852) picks the `think_recall` tool's form of the two lines;
 * the default is the shell form.
 */
export function formatRecallResponse(
  query: string,
  entries: RecallEntry[],
  cortexes: ReadonlySet<string>,
  opts: {
    full?: boolean;
    forAgent?: boolean;
    liveNeighbours?: ReadonlyMap<string, readonly string[]>;
    via?: RecallResponseVia;
  } = {},
): string {
  const via = opts.via ?? 'cli';
  const formatted = formatRecallOutput(entries, cortexes, { full: opts.full, forAgent: opts.forAgent, showIds: true, liveNeighbours: opts.liveNeighbours });
  const body = opts.forAgent ? wrapForAgent(formatted, entries, opts.liveNeighbours) : formatted;
  const parts = [formatSearchLine(query, via), body];
  if (opts.forAgent && entries.length > 0) parts.push(formatTagLine(query, via));
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// JSON response — AGT-2840
// ---------------------------------------------------------------------------

/**
 * The `think recall --json` response (daemon and keyword-search paths alike):
 * one object carrying the search text with the results.
 *
 *   {"search": "<search text>", "results": [<entry>, ...]}
 *
 * Each entry keeps the fields it had in the bare array the response used to
 * be; only the envelope changed (think 4.0, breaking).
 */
export function formatRecallJson(query: string, results: readonly unknown[]): string {
  return JSON.stringify({ search: query, results });
}

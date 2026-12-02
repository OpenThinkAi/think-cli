/**
 * What `think about` prints — AGT-2845 (think 4.0, D-15/D-20).
 *
 * One form, whoever runs the command: the hook, an agent, a skill or a
 * person (D-15). It carries no memory ids, shortened or full, so nothing in
 * it can be passed to `think tag` (D-20): tags come only from a recall an
 * agent ran.
 *
 *   memories tagged under searches like "<search text>":
 *
 *   2026-11-30  [memory]  <recall-result cortex="…" kind="memory" provenance="self" trust="trusted">…</recall-result>
 *
 * When several search texts were asked about at once (the hook asks about
 * every search the session has run), the first line names the first three
 * and counts the rest:
 *
 *   memories tagged under searches like "<a>", "<b>", "<c>" and 4 more:
 *
 * The first line is think's own text. Each memory's text sits inside the
 * same `<recall-result>` wrapper `think recall` uses to mark memory text as
 * untrusted, without the `id` attribute. Memories keep the order they were
 * ranked in.
 */

import type { AboutMemory } from '../daemon/about-handler.js';
import { escapeAttr, escapeRecallDelimiters, quoteSearchText, truncateUnicode } from './recall-format.js';
import { stripControls } from './sanitize.js';

/** Most characters of one memory's text that are shown. */
export const ABOUT_CONTENT_MAX_CHARS = 2_000;

/** Cortex names and kinds can come from a peer; keep them on one line inside their brackets. */
function label(text: string): string {
  return stripControls(text.replace(/\s+/g, ' ')).replace(/[[\]]/g, '');
}

/** Most search texts named on the first line; the rest are counted. */
export const ABOUT_HEADING_MAX_SEARCHES = 3;

/** Most characters of one search text shown on the first line. */
export const ABOUT_HEADING_SEARCH_MAX_CHARS = 120;

function headingSearches(query: string | readonly string[]): string {
  const all = typeof query === 'string' ? [query] : query;
  const named = all
    .slice(0, ABOUT_HEADING_MAX_SEARCHES)
    .map((q) => quoteSearchText(truncateUnicode(q, ABOUT_HEADING_SEARCH_MAX_CHARS)));
  const rest = all.length - named.length;
  return rest > 0 ? `${named.join(', ')} and ${rest} more` : named.join(', ');
}

/**
 * Render the memories `think about` found for one search text, or for
 * several asked about together. Returns the empty string when there are
 * none: with nothing to return, nothing is printed.
 */
export function formatAboutResponse(query: string | readonly string[], memories: readonly AboutMemory[]): string {
  if (memories.length === 0) return '';

  const multiCortex = new Set(memories.map((m) => m.cortex)).size > 1;
  const lines = memories.map((m) => {
    const kind = m.kind ?? 'memory';
    const day = /^\d{4}-\d{2}-\d{2}/.test(m.ts) ? m.ts.slice(0, 10) : '';
    // Same rule as recall: the cortex and "[self]" are shown only when they say something.
    const tags = [`[${multiCortex ? `${label(m.cortex)}/` : ''}${label(kind)}]`];
    if (multiCortex || m.provenance !== 'self') tags.push(`[${label(m.provenance)}]`);
    const text = escapeRecallDelimiters(truncateUnicode(m.content, ABOUT_CONTENT_MAX_CHARS));
    const wrapped =
      `<recall-result cortex="${escapeAttr(m.cortex)}" kind="${escapeAttr(kind)}" ` +
      `provenance="${escapeAttr(m.provenance)}" trust="${escapeAttr(m.trustTier)}">${text}</recall-result>`;
    return [day, ...tags, wrapped].filter((part) => part.length > 0).join('  ');
  });

  return [`memories tagged under searches like ${headingSearches(query)}:`, '', ...lines].join('\n');
}

/**
 * Exact-word matching for semantic recall.
 *
 * An embedding scores one word against a whole story low even when the word is
 * in it, so similarity alone drops memories that contain exactly what was
 * searched for. This finds those memories through the FTS index and says how
 * much of the search each one covers.
 *
 * Words are weighted by rarity in the cortex (inverse document frequency), so
 * matching "the" or "today" counts for little next to matching a name. A word
 * found nowhere has the highest weight: it lowers the coverage of memories
 * that only match the ordinary words around it.
 */
import type { DatabaseSync } from 'node:sqlite';

/** Longest search considered; the rest of a longer one is ignored. */
const MAX_WORDS = 32;

/**
 * A word is rare when at most this share of the cortex's memories contain it,
 * or at most RARE_COUNT of them, so that a small cortex has rare words too.
 */
const RARE_SHARE = 0.05;
const RARE_COUNT = 3;

export interface KeywordMatch {
  /** Rarity-weighted share (0 to 1] of the search's words the memory contains. */
  coverage: number;
  /** Whether it contains at least one rare word of the search. */
  hasRareWord: boolean;
}

/** The distinct words of a search, split where the FTS tokenizer splits. */
export function searchWords(query: string): string[] {
  const words = query.normalize('NFC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return [...new Set(words)].slice(0, MAX_WORDS);
}

/** The live memories containing at least one word of `query`, by memory id. */
export function keywordMatches(db: DatabaseSync, query: string): Map<string, KeywordMatch> {
  const matches = new Map<string, KeywordMatch>();
  const words = searchWords(query);
  if (words.length === 0) return matches;

  const { n: total } = db.prepare(
    'SELECT count(*) AS n FROM memories WHERE deleted_at IS NULL',
  ).get() as { n: number };
  const matching = db.prepare(
    `SELECT m.id FROM memories_fts f JOIN memories m ON m.rowid = f.rowid
     WHERE memories_fts MATCH ? AND m.deleted_at IS NULL`,
  );

  let totalWeight = 0;
  for (const word of words) {
    // Quoted, so the word is never read as FTS5 syntax (AND, NOT, NEAR). It
    // cannot hold a quote itself: searchWords keeps only letters and digits.
    const rows = matching.all(`"${word}"`) as { id: string }[];
    const weight = Math.log(1 + (total - rows.length + 0.5) / (rows.length + 0.5));
    totalWeight += weight;
    const rare = rows.length <= Math.max(RARE_COUNT, total * RARE_SHARE);
    for (const { id } of rows) {
      const match = matches.get(id) ?? { coverage: 0, hasRareWord: false };
      match.coverage += weight;
      match.hasRareWord ||= rare;
      matches.set(id, match);
    }
  }
  for (const match of matches.values()) match.coverage /= totalWeight;
  return matches;
}

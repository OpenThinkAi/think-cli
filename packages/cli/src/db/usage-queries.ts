/**
 * Read layer for the retro-surfacing log (usage.db).
 *
 * think 4.0 (AGT-2862, D-32): recall no longer records retro surfacings and
 * the `think retro-usage` report is gone. What is left reads the rows written
 * before 4.0, for the retro curator until it is removed as well.
 */

import { getUsageDb } from './usage-db.js';

/** Per-retro surfacing telemetry for one cortex (the inputs the composite needs
 *  beyond `occurrences`, which the caller already has from the `retros` table). */
export interface RetroSurfacingTelemetry {
  briefCount: number;
  sessionStartCount: number;
  midSessionCount: number;
  /** Most-recent high-similarity (score ≥ threshold) surfacing, or null. */
  lastHighSimilarityAt: string | null;
}

/**
 * Aggregate the surfacing telemetry for every retro that has surfaced in a
 * given cortex, keyed by retro_id. Used by the curator (AGT-460) to compute the
 * composite value signal for promotion. Retros with no surfacing rows are
 * simply absent from the map — the caller treats a miss as all-zero telemetry.
 *
 * `highSimilarityThreshold` selects which surfacings count toward the recency
 * bonus; pass the resolved config value.
 */
export function getRetroSurfacingTelemetry(
  cortex: string,
  highSimilarityThreshold: number,
): Map<string, RetroSurfacingTelemetry> {
  const db = getUsageDb();
  const rows = db
    .prepare(
      `SELECT retro_id,
              SUM(CASE WHEN source = 'brief'  THEN 1 ELSE 0 END) AS brief,
              SUM(CASE WHEN session_seq = 1   THEN 1 ELSE 0 END) AS started,
              SUM(CASE WHEN session_seq > 1   THEN 1 ELSE 0 END) AS mid,
              MAX(CASE WHEN score >= ? THEN surfaced_at END)     AS last_high_sim
       FROM retro_surfacings
       WHERE cortex = ?
       GROUP BY retro_id`,
    )
    .all(highSimilarityThreshold, cortex) as unknown as {
    retro_id: string;
    brief: number;
    started: number;
    mid: number;
    last_high_sim: string | null;
  }[];

  const map = new Map<string, RetroSurfacingTelemetry>();
  for (const r of rows) {
    map.set(r.retro_id, {
      briefCount: r.brief,
      sessionStartCount: r.started,
      midSessionCount: r.mid,
      lastHighSimilarityAt: r.last_high_sim,
    });
  }
  return map;
}

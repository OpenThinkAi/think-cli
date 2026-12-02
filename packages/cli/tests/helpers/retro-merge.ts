/**
 * What a think 3.x retro curator wrote when it merged two retros: the
 * canonical row's occurrences go up by one and the duplicate is tombstoned
 * `merged_into:<canonical>`. think 4.0 removed the curator (AGT-2861), but a
 * 3.x peer can still sync merged rows, so the sync and query tests build them
 * with this.
 */
import { getCortexDb } from '../../src/db/engrams.js';

export function mergeRetro(cortexName: string, canonicalId: string, mergedId: string): void {
  const db = getCortexDb(cortexName);
  const now = new Date().toISOString();

  db.exec('BEGIN');
  try {
    db.prepare(
      `UPDATE retros
       SET occurrences = occurrences + 1,
           sync_version = (SELECT COALESCE(MAX(sync_version), 0) + 1 FROM retros)
       WHERE id = ? AND cortex_name = ?`
    ).run(canonicalId, cortexName);

    db.prepare(
      `UPDATE retros
       SET tombstoned_at = ?,
           tombstone_reason = ?,
           sync_version = (SELECT COALESCE(MAX(sync_version), 0) + 1 FROM retros)
       WHERE id = ? AND cortex_name = ?`
    ).run(now, `merged_into:${canonicalId}`, mergedId, cortexName);

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

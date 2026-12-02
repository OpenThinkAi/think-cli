/**
 * Apply compaction result — AGT-301
 *
 * Takes the LLM result from `runCompaction` (AGT-298) and applies it atomically:
 *
 *   1. Insert new compacted entry into L1 (active JSONL page) + L2 with
 *      embedding + activity_seq.
 *   2. Insert (raw_id, compacted_id) rows into `compaction_links` (AGT-271).
 *   3. For each id in `llmResult.supersedes`: mark the corresponding L2 row
 *      with `superseded_at` + `superseded_by` (idempotent — only updates rows
 *      where `superseded_at IS NULL`). Mirrors `applySupersession` from AGT-304.
 *
 * All three mutations execute inside a single SQLite transaction so a crash
 * between any two steps cannot leave L2 in a partially-applied state.
 *
 * L1 is written before the transaction opens (L1 is append-only and not
 * transactional). On crash between L1 write and L2 transaction commit, the
 * raw entry is left uncompacted (a later `think compaction backfill` skips it
 * once the compacted L1 line covers it). The compacted L1 line will be
 * re-read on the next reindex.
 *
 * Security note: `safeCortex` is received pre-sanitized from the caller
 * (post-AGT-304 pattern). This module trusts the value; passing an
 * unsanitized cortex name is a programmer error.
 */

import { v7 as uuidv7 } from 'uuid';
import { getCortexDb } from '../../db/engrams.js';
import { assignNextSeq } from '../../db/activity-seq.js';
import { getConfig, getPeerId } from '../../lib/config.js';
import embed, { EMBEDDING_MODEL_NAME } from '../../lib/embed.js';
import { enqueueL1Outbox } from '../../lib/l1-page.js';
import { isStructuralTopic, mergeTopics, parseTopicsJson } from '../../lib/topics.js';
import { pushDebouncer } from '../push-debouncer.js';
import type { SupersedesMode } from '../../lib/compaction-config.js';
import type { CompactionSuccess, NewEntry } from './call.js';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Apply a compaction result produced by `runCompaction`:
 *
 * 1. Build and write the new compacted L1 entry.
 * 2. Embed its content and insert into L2 with activity_seq.
 * 3. In a single SQLite transaction:
 *    a. Insert L2 row for the compacted entry.
 *    b. Insert `compaction_links` rows for each (rawEntry.id, compactedId).
 *    c. Mark each id in `llmResult.supersedes` with superseded_at / superseded_by
 *       (idempotent — only rows where superseded_at IS NULL are updated).
 *
 * Step (c) depends on the mode (`compaction.supersedes`, think-cli#133):
 *   - `apply` (default): as above.
 *   - `hold` (think-cli#121 review mode; also `applySupersedes: false`):
 *     nothing is hidden. Each proposed id is recorded in
 *     `supersession_proposals` for `think supersession list --proposed`.
 *   - `off`: nothing is hidden and nothing is recorded.
 * In `hold` and `off` the compacted L1 line is written with an empty
 * `supersedes`, since none has been applied.
 *
 * @param rawEntry  The original raw entry that was compacted. Must include `id`.
 * @param llmResult The successful compaction result from `runCompaction`.
 * @param safeCortex Cortex name. Must already be sanitized by the caller.
 * @returns The compacted entry's id, the ids actually marked superseded, and
 *          the ids recorded as proposals.
 */
export async function applyCompaction(
  rawEntry: NewEntry & { id: string },
  llmResult: CompactionSuccess,
  safeCortex: string,
  options: { applySupersedes?: boolean; supersedes?: SupersedesMode } = {},
): Promise<AppliedCompaction> {
  const mode: SupersedesMode = options.supersedes ?? (options.applySupersedes === false ? 'hold' : 'apply');
  const applySupersedes = mode === 'apply';
  const compactedId = uuidv7();
  const ts = new Date().toISOString();
  const config = getConfig();
  const author = config.cortex?.author ?? 'unknown';
  const origin_peer_id = getPeerId();

  // Issue #86: structural repo:<context> tags on the raw entry must survive
  // compaction — `think brief` filters on them. Descriptive topics may be
  // freely re-derived by the LLM, but structural ones carry scope, not prose.
  const rawRow = getCortexDb(safeCortex).prepare(
    `SELECT topics_json FROM memories WHERE id = ?`,
  ).get(rawEntry.id) as { topics_json: string | null } | undefined;
  const structuralTopics = parseTopicsJson(rawRow?.topics_json).filter(isStructuralTopic);
  const topics = mergeTopics(structuralTopics, llmResult.topics);

  // ── Step 1: build the new compacted L1 entry ─────────────────────────────
  // The line is enqueued to `l1_outbox` (inside the L2 transaction below) and
  // appended to the cortex branch by the push-debouncer's serialized drain —
  // via git plumbing, with no worktree `git switch` (#70 Option B / AGT-458).
  const l1Entry: Record<string, unknown> = {
    id: compactedId,
    ts,
    author,
    origin_peer_id,
    kind: 'memory',
    content: llmResult.compacted_text,
    topics,
    supersedes: applySupersedes ? llmResult.supersedes : [],
    compacted_from: [rawEntry.id],
    decisions: [],
    source_ids: [],
    deleted_at: null,
  };
  const l1Line = JSON.stringify(l1Entry);

  // ── Step 2: embed the compacted content ──────────────────────────────────
  const embeddingVec = await embed(llmResult.compacted_text);
  const embeddingBytes = Buffer.from(
    embeddingVec.buffer,
    embeddingVec.byteOffset,
    embeddingVec.byteLength,
  );

  // ── Step 3: atomic L2 writes ──────────────────────────────────────────────
  const activitySeq = assignNextSeq(safeCortex);
  const db = getCortexDb(safeCortex);
  const applied: string[] = [];
  const proposed: string[] = [];

  db.exec('BEGIN');
  try {
    // 3a. Insert compacted entry into L2
    db.prepare(`
      INSERT OR IGNORE INTO memories
        (id, ts, author, content, source_ids, created_at, deleted_at,
         sync_version, origin_peer_id, embedding, embedding_model, activity_seq,
         kind, topics_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
    `).run(
      compactedId,
      ts,
      author,
      llmResult.compacted_text,
      JSON.stringify([]),
      ts,
      null,
      origin_peer_id,
      embeddingBytes,
      EMBEDDING_MODEL_NAME,
      activitySeq,
      'memory',
      JSON.stringify(topics),
    );

    // 3b. Insert compaction_links row for (rawEntry.id, compactedId)
    db.prepare(
      'INSERT OR IGNORE INTO compaction_links (raw_id, compacted_id) VALUES (?, ?)',
    ).run(rawEntry.id, compactedId);

    // 3c. Mark superseded entries (prompt-injection guard: only IDs that are
    // in the `supersedes` list returned by the LLM; caller already filtered
    // these against the actual candidate set before passing llmResult in).
    if (llmResult.supersedes.length > 0 && applySupersedes) {
      const supersededStmt = db.prepare(
        `UPDATE memories
         SET superseded_at = ?, superseded_by = ?
         WHERE id = ? AND superseded_at IS NULL`,
      );
      for (const id of llmResult.supersedes) {
        if (Number(supersededStmt.run(ts, compactedId, id).changes) > 0) applied.push(id);
      }
    } else if (llmResult.supersedes.length > 0 && mode === 'hold') {
      const proposeStmt = db.prepare(
        `INSERT OR IGNORE INTO supersession_proposals (target_id, superseded_by, raw_id, proposed_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const id of llmResult.supersedes) {
        proposeStmt.run(id, compactedId, rawEntry.id, ts);
        proposed.push(id);
      }
    }

    // 3d. Enqueue the compacted L1 line for the push-debouncer drain. Inside
    // the same transaction as the L2 row so the two land atomically — a crash
    // between them can't leave the L1 page and L2 index disagreeing.
    enqueueL1Outbox(db, compactedId, l1Line, ts);

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  // Schedule the debounced plumbing append + push for the enqueued line.
  pushDebouncer.notify(safeCortex);

  log(
    `compaction applied (raw=${rawEntry.id}, compacted=${compactedId}, cortex=${safeCortex}): ` +
    `supersedes=[${applied.join(', ')}]` +
    (mode === 'hold' ? ` proposed=[${proposed.join(', ')}] (not applied)` : '') +
    (mode === 'off' && llmResult.supersedes.length > 0
      ? ` (${llmResult.supersedes.length} proposed supersession(s) dropped: compaction.supersedes is off)`
      : '') +
    ` topics=[${topics.join(', ')}]`,
  );

  return { compactedId, applied, proposed };
}

export interface AppliedCompaction {
  compactedId: string;
  /** Ids this compaction marked superseded (hidden from recall on this machine). */
  applied: string[];
  /** Ids recorded as proposals instead, in `hold` mode. */
  proposed: string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Write a timestamped line to stderr (daemon log). */
function log(msg: string): void {
  process.stderr.write(`[${new Date().toISOString()}] [compaction-apply] ${msg}\n`);
}

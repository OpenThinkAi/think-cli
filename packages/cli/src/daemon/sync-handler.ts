/**
 * Daemon `sync` method handler — AGT-286
 *
 * Accepts: { cortex, content, kind, topics? }
 * Steps:
 *   1. Validate params (content non-empty and within byte limit, kind in
 *      allowed set, cortex exists).
 *   2. Generate uuidv7 id.
 *   3. Build the unified L1 entry object.
 *   4. Append to the active L1 JSONL page (rotate at 1000 entries).
 *   5. Embed content via embed().
 *      NOTE: if embed() throws here, nothing has been written (neither the
 *      L2 row nor the outbox row that becomes the L1 line), and the caller
 *      sees the error.
 *   6. INSERT into L2 (memories table) with embedding + assignNextSeq.
 *      `kind` and `topics` ARE persisted to L2: the insert below writes the
 *      `kind` and `topics_json` columns (migration 14), so kind-filtered and
 *      topic-scoped recall work directly against L2. (This supersedes the
 *      original AGT-286 "L1 only for now" plan, which a later schema extension
 *      already completed.)
 *   7. Return { entry_id, status, warnings }.
 *
 * A memory write only stores the memory (think 4.0, AGT-2853): nothing is
 * queued for compaction and no model is called for `kind=memory`.
 *
 * Retros are retired (think 4.0, AGT-2860 / D-32): a `kind=retro` write is
 * accepted and stored as an ordinary memory with its topics as given — no
 * length or junk-shape gate, no near-duplicate fold. A `force` param from an
 * older client is accepted and ignored.
 */

import fs from 'node:fs';
import { v7 as uuidv7 } from 'uuid';
import { getConfig, getPeerId } from '../lib/config.js';
import { getIndexDbPath, sanitizeName } from '../lib/paths.js';
import { getCortexDb } from '../db/engrams.js';
import { assignNextSeq } from '../db/activity-seq.js';
import embed, { EMBEDDING_MODEL_NAME } from '../lib/embed.js';
import { pushDebouncer } from './push-debouncer.js';
import {
  buildL1Entry,
  storedKind,
  validateEntryFields,
  type EntryKind,
  parseEntryDate,
} from '../lib/l1-entry.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SyncParams {
  cortex: string;
  content: string;
  kind: EntryKind;
  topics?: string[];
  /** When it happened, ISO-8601. Default: now. Never later than now. */
  ts?: string;
  /**
   * When true, the push-debouncer schedules the local git commit but skips
   * the remote push for this write cycle. Intended for AGT-293 offline mode
   * and integration tests that run without a remote.
   */
  skipPush?: boolean;
}

/**
 * Response shape for the `sync` RPC.
 *
 * - `status: 'stored'` — entry written to L1 and L2 successfully. Nothing
 *   runs after the write: no model is called and no entry is marked
 *   superseded or deleted as a duplicate (think 4.0, AGT-2859).
 * - `status: 'queued'` — reserved; never returned by this implementation.
 * - `warnings` — advisory messages (e.g. fields accepted but not yet
 *   queryable via L2). Callers should surface these to the user.
 */
export interface SyncResult {
  entry_id: string;
  status: 'stored' | 'queued';
  warnings?: string[];
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validates the raw RPC params and returns a typed `SyncParams`.
 * Throws `Error` with a user-readable message that names the offending field.
 */
function validateSyncParams(raw: Record<string, unknown>): SyncParams {
  const { cortex, content, kind, topics, ts, skipPush } = raw;

  if (typeof cortex !== 'string' || cortex.length === 0) {
    throw new Error("invalid field 'cortex': must be a non-empty string");
  }

  // Shared with the daemon-down CLI fallback (lib/l1-fallback.ts) so an
  // offline write can never enqueue an entry this handler would reject.
  // `topics` is checked for array-of-strings inside.
  validateEntryFields(content, kind, topics);

  const parsedTopics = topics === undefined ? undefined : (topics as string[]);

  return {
    cortex,
    content: content as string,
    // Retros are stored as memories (AGT-2860): normalised here so the L1
    // line and the L2 row both say `memory`.
    kind: storedKind(kind as EntryKind),
    topics: parsedTopics,
    ts: ts === undefined ? undefined : parseEntryDate(ts),
    skipPush: skipPush === true,
  };
}

// ---------------------------------------------------------------------------
// Cortex existence check
// ---------------------------------------------------------------------------

/**
 * A cortex "exists" when its L2 database file is present on disk.
 * (The DB is created by `think cortex create` / `getCortexDb` on first access.)
 *
 * Calls `sanitizeName` to guard against path-traversal: names with `..`,
 * path separators, or non-`[a-zA-Z0-9_-]` characters cause `sanitizeName`
 * to throw, which is caught here and returned as `false` (not found).
 * This invariant is the authoritative path-safety gate for this module.
 */
function cortexExists(cortexName: string): boolean {
  try {
    const dbPath = getIndexDbPath(sanitizeName(cortexName));
    return fs.existsSync(dbPath);
  } catch {
    // sanitizeName threw — invalid name; treat as not found
    return false;
  }
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

/**
 * Handle one `sync` request from the daemon protocol.
 *
 * Exported as a standalone async function so it can be unit-tested without
 * spinning up a full socket server. The daemon's dispatchRequest wires it
 * in via the `daemonMethods` map in `daemon/index.ts`.
 */
export async function handleSync(params: Record<string, unknown>): Promise<SyncResult> {
  // --- validation ---
  // validateSyncParams throws Error with a user-readable message on failure.
  const { cortex, content, kind, topics, skipPush, ts: givenTs } = validateSyncParams(params);

  if (!cortexExists(cortex)) {
    throw new Error(`cortex '${cortex}' not found; run: think cortex create ${cortex}`);
  }

  // Re-sanitize for use in filesystem/DB operations. cortexExists() guarantees
  // the name is valid (it would have returned false otherwise), so this call
  // cannot throw — it exists to keep the safe name visible at each use site.
  const safeCortex = sanitizeName(cortex);

  // --- build L1 entry ---
  const id = uuidv7();
  const ts = givenTs ?? new Date().toISOString();
  const config = getConfig();
  const author = config.cortex?.author ?? 'unknown';
  const origin_peer_id = getPeerId();

  // Shared builder (lib/l1-entry.ts) — it owns the schema placeholders the
  // v3 entry model requires (README § "The entry model") and is the same
  // builder the daemon-down CLI fallback uses, so the two writers can never
  // emit different shapes.
  const entry = buildL1Entry({ id, ts, author, origin_peer_id, kind, content, topics });

  const line = JSON.stringify(entry);

  // --- embed ---
  // NOTE: if embed() throws here, neither L1 nor L2 has the entry — the
  // outbox row below is the only durable record, and we never insert it
  // when embed throws. Equivalent to the previous "embed errors lose the
  // L2 row" failure mode but cleaner — there is no half-written L1 to
  // reconcile via compaction replay.
  const embeddingVec = await embed(content);
  // Use byteOffset + byteLength so we only store the Float32Array's view
  // of the backing buffer — safe even when the HuggingFace pipeline returns
  // a subarray view over a larger pooled ArrayBuffer.
  const embeddingBytes = Buffer.from(
    embeddingVec.buffer,
    embeddingVec.byteOffset,
    embeddingVec.byteLength,
  );

  // --- insert into L2 ---
  const activitySeq = assignNextSeq(safeCortex);
  const db = getCortexDb(safeCortex);

  // L2 memory row + l1_outbox row land atomically. Either both writes
  // happen or neither — if the transaction rolls back, the caller sees
  // the error and no half-written state survives.
  //
  // Why outbox instead of writing L1 directly: the L1 page file lives in
  // the shared cortex repo's working tree, which can only have one branch
  // checked out at a time. A concurrent sync to a *different* cortex would
  // race on `git switch` (see push-debouncer's `_executeLock` for the full
  // explanation). The outbox row is the durable hand-off; the push-debouncer
  // drains the queue under a global mutex, so cross-cortex writes serialize
  // on the tree instead of trampling each other.
  const insertMemory = db.prepare(`
    INSERT OR IGNORE INTO memories
      (id, ts, author, content, source_ids, created_at, deleted_at,
       sync_version, origin_peer_id, embedding, embedding_model, activity_seq,
       kind, topics_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
  `);
  const insertOutbox = db.prepare(
    'INSERT INTO l1_outbox (entry_id, line, created_at) VALUES (?, ?, ?)',
  );

  const writeBoth = db.prepare('BEGIN');
  const commitBoth = db.prepare('COMMIT');
  const rollbackBoth = db.prepare('ROLLBACK');
  writeBoth.run();
  try {
    insertMemory.run(
      id,
      ts,
      author,
      content,
      JSON.stringify([]),
      ts,
      null,
      origin_peer_id,
      embeddingBytes,
      EMBEDDING_MODEL_NAME,
      activitySeq,
      kind,
      JSON.stringify(topics ?? []),
    );
    insertOutbox.run(id, line, ts);
    commitBoth.run();
  } catch (err) {
    try { rollbackBoth.run(); } catch { /* best effort */ }
    throw err;
  }

  // Writing a memory only stores it: nothing is queued for compaction, no
  // model is called, and nothing is marked superseded or deleted as a
  // duplicate afterwards (think 4.0, AGT-2853, AGT-2859, AGT-2860).

  // Schedule a debounced git commit + push for this cortex (AGT-309).
  // `skipPush` suppresses the remote push when the caller is offline or
  // running integration tests that have no configured remote (AGT-293).
  pushDebouncer.notify(safeCortex, skipPush);

  return {
    entry_id: id,
    status: 'stored',
  };
}

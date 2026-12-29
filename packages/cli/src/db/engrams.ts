import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getIndexDbPath, getIndexDir, ensureThinkDirs, ensureCortexParentDirs } from '../lib/paths.js';
import { getPeerId } from '../lib/config.js';
import { runMigrations } from './migrate.js';
import type { Migration } from './migrate.js';

const dbs = new Map<string, DatabaseSync>();

/** @internal Exported only for migration tests; do not consume from production code. */
export const migrations: Migration[] = [
  {
    version: 1,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS engrams (
          id TEXT PRIMARY KEY NOT NULL,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          evaluated_at TEXT,
          promoted INTEGER,
          deleted_at TEXT
        ) STRICT;
      `);

      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS engrams_fts
          USING fts5(content, content='engrams', content_rowid='rowid');
      `);

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS engrams_ai AFTER INSERT ON engrams BEGIN
          INSERT INTO engrams_fts(rowid, content) VALUES (new.rowid, new.content);
        END;
      `);

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS engrams_ad AFTER DELETE ON engrams BEGIN
          INSERT INTO engrams_fts(engrams_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
        END;
      `);
    },
  },
  {
    version: 2,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS memories (
          id TEXT PRIMARY KEY NOT NULL,
          ts TEXT NOT NULL,
          author TEXT NOT NULL,
          content TEXT NOT NULL,
          source_ids TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          deleted_at TEXT,
          sync_version INTEGER NOT NULL DEFAULT 0
        ) STRICT;
      `);

      db.exec('CREATE INDEX IF NOT EXISTS idx_memories_ts ON memories(ts);');
      db.exec('CREATE INDEX IF NOT EXISTS idx_memories_sync_version ON memories(sync_version);');

      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts
          USING fts5(content, content='memories', content_rowid='rowid');
      `);

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
        END;
      `);

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
        END;
      `);

      db.exec(`
        CREATE TABLE IF NOT EXISTS longterm_summary (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          content TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          sync_version INTEGER NOT NULL DEFAULT 0
        ) STRICT;
      `);

      db.exec(`
        CREATE TABLE IF NOT EXISTS sync_cursors (
          backend TEXT NOT NULL,
          direction TEXT NOT NULL,
          cursor_value TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (backend, direction)
        ) STRICT;
      `);
    },
  },
  {
    version: 3,
    up: (db) => {
      db.exec('ALTER TABLE engrams ADD COLUMN episode_key TEXT;');
      db.exec('CREATE INDEX IF NOT EXISTS idx_engrams_episode_key ON engrams(episode_key);');
      db.exec('ALTER TABLE memories ADD COLUMN episode_key TEXT;');
      db.exec('CREATE INDEX IF NOT EXISTS idx_memories_episode_key ON memories(episode_key);');
    },
  },
  {
    version: 4,
    up: (db) => {
      db.exec('ALTER TABLE engrams ADD COLUMN context TEXT;');
      db.exec('ALTER TABLE engrams ADD COLUMN decisions TEXT;');
    },
  },
  {
    version: 5,
    up: (db) => {
      db.exec('ALTER TABLE memories ADD COLUMN decisions TEXT;');
    },
  },
  {
    version: 6,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS long_term_events (
          id TEXT PRIMARY KEY NOT NULL,
          ts TEXT NOT NULL,
          author TEXT NOT NULL,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          topics TEXT NOT NULL DEFAULT '[]',
          supersedes TEXT,
          source_memory_ids TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          deleted_at TEXT,
          sync_version INTEGER NOT NULL DEFAULT 0
        ) STRICT;
      `);

      db.exec('CREATE INDEX IF NOT EXISTS idx_lte_ts ON long_term_events(ts);');
      db.exec('CREATE INDEX IF NOT EXISTS idx_lte_sync_version ON long_term_events(sync_version);');
      db.exec('CREATE INDEX IF NOT EXISTS idx_lte_supersedes ON long_term_events(supersedes);');

      // FTS over title + content for keyword search during recall.
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS long_term_events_fts
          USING fts5(title, content, content='long_term_events', content_rowid='rowid');
      `);

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS long_term_events_ai AFTER INSERT ON long_term_events BEGIN
          INSERT INTO long_term_events_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
        END;
      `);

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS long_term_events_ad AFTER DELETE ON long_term_events BEGIN
          INSERT INTO long_term_events_fts(long_term_events_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content);
        END;
      `);
    },
  },
  {
    version: 7,
    up: (db) => {
      // Identifies the peer that originally produced each memory. Locally-
      // written rows are stamped with this peer's id; rows ingested from
      // another peer (via the local-fs adapter, HiveDB, etc.) carry the
      // originator's id — without this, attribution is lost the moment a
      // memory crosses a peer boundary.
      db.exec('ALTER TABLE memories ADD COLUMN origin_peer_id TEXT;');
      db.exec('CREATE INDEX IF NOT EXISTS idx_memories_origin_peer_id ON memories(origin_peer_id);');

      // Eager backfill of pre-v7 rows to the local peer. This is correct
      // for genuinely-local rows and lossy for rows that were already
      // ingested from another peer pre-v7 — but pre-v7 there was no
      // signal to recover anywhere on disk, so backfilling to local is
      // the only available rule. Going forward, attribution for ingested
      // rows is preserved from the JSONL line. Eager (rather than lazy
      // NULL) keeps existing recall/list/summary behaviour unchanged.
      const peerId = getPeerId();
      db.prepare('UPDATE memories SET origin_peer_id = ? WHERE origin_peer_id IS NULL').run(peerId);
    },
  },
  {
    version: 8,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS retros (
          id TEXT PRIMARY KEY NOT NULL,
          content TEXT NOT NULL,
          kind TEXT,
          cortex_name TEXT NOT NULL,
          created_at TEXT NOT NULL,
          occurrences INTEGER NOT NULL DEFAULT 1,
          tombstoned_at TEXT,
          tombstone_reason TEXT,
          sync_version INTEGER NOT NULL DEFAULT 0
        ) STRICT;
      `);

      db.exec('CREATE INDEX IF NOT EXISTS idx_retros_sync_version ON retros(sync_version);');

      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS retros_fts
          USING fts5(content, content='retros', content_rowid='rowid');
      `);

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS retros_ai AFTER INSERT ON retros BEGIN
          INSERT INTO retros_fts(rowid, content) VALUES (new.rowid, new.content);
        END;
      `);

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS retros_ad AFTER DELETE ON retros BEGIN
          INSERT INTO retros_fts(retros_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
        END;
      `);
    },
  },
  {
    version: 9,
    up: (db) => {
      db.exec('ALTER TABLE retros ADD COLUMN promoted INTEGER NOT NULL DEFAULT 0;');
      db.exec('ALTER TABLE retros ADD COLUMN last_recalled_at TEXT;');
      db.exec('ALTER TABLE retros ADD COLUMN recalled_count INTEGER NOT NULL DEFAULT 0;');

      db.exec(`
        CREATE TABLE IF NOT EXISTS retro_curator_runs (
          run_at TEXT PRIMARY KEY NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 10,
    up: (db) => {
      // Mirrors the v7 origin_peer_id rollout for memories. AGT-192 will
      // wire <peer>-retros.jsonl push/pull, at which point retros start
      // crossing peer boundaries; without this column the curator's
      // dedupe-merge would lose attribution on the canonical row.
      db.exec('ALTER TABLE retros ADD COLUMN origin_peer_id TEXT;');
      db.exec('CREATE INDEX IF NOT EXISTS idx_retros_origin_peer_id ON retros(origin_peer_id);');

      // Eager backfill of pre-v10 rows to the local peer. Pre-v10 there
      // was no cross-peer ingestion path for retros, so every existing
      // row is genuinely-local and this assignment is correct. Future
      // ingested rows preserve the wire-format's origin_peer_id via
      // insertRetroIfNotExists.
      const peerId = getPeerId();
      db.prepare('UPDATE retros SET origin_peer_id = ? WHERE origin_peer_id IS NULL').run(peerId);
    },
  },
  {
    version: 11,
    up: (db) => {
      // Add embedding columns for v3 vector recall. Both are nullable so
      // existing rows and new writes before the embedding pipeline runs
      // (AGT-278) continue to work unchanged.
      const cols = db.prepare('PRAGMA table_info(memories)').all() as { name: string }[];
      if (!cols.some(c => c.name === 'embedding')) {
        db.exec('ALTER TABLE memories ADD COLUMN embedding BLOB;');
      }
      if (!cols.some(c => c.name === 'embedding_model')) {
        db.exec('ALTER TABLE memories ADD COLUMN embedding_model TEXT;');
      }
    },
  },
  {
    version: 12,
    up: (db) => {
      // Reverse index for `think expand <id>` (AGT-271). Populated when
      // compacted entries are indexed (AGT-303). Fully rebuildable from
      // entries by unpacking compacted_from arrays. Uses IF NOT EXISTS
      // so re-running the migration is a no-op.
      db.exec(`
        CREATE TABLE IF NOT EXISTS compaction_links (
          raw_id TEXT NOT NULL,
          compacted_id TEXT NOT NULL,
          PRIMARY KEY (raw_id, compacted_id)
        ) STRICT;
      `);

      // The composite PRIMARY KEY (raw_id, compacted_id) already serves
      // "WHERE raw_id = ?" via its leading-column prefix — no separate
      // forward index needed. Add an explicit index for the reverse path
      // so getRawForCompaction (WHERE compacted_id = ?) avoids full scans.
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_compaction_links_compacted_id
          ON compaction_links(compacted_id);
      `);
    },
  },
  {
    version: 13,
    up: (db) => {
      // Add activity_seq column for v3 recency-weighted vector recall. The
      // value is a stable integer position computed by ORDER BY ts ASC, id ASC
      // within each cortex — stable across peers because it derives from L1
      // contents, not local arrival time. Nullable so existing rows and new
      // writes before the reindex backfill runs (AGT-292) are unaffected.
      const cols = db.prepare('PRAGMA table_info(memories)').all() as { name: string }[];
      if (!cols.some(c => c.name === 'activity_seq')) {
        db.exec('ALTER TABLE memories ADD COLUMN activity_seq INTEGER;');
      }
      // Descending index for fast "give me the most recent N" queries.
      db.exec('CREATE INDEX IF NOT EXISTS idx_entries_activity_seq ON memories(activity_seq DESC);');
    },
  },
  {
    version: 14,
    up: (db) => {
      // Add supersession columns for AGT-304. Both nullable — null means the
      // entry has never been superseded. `superseded_at` is an ISO-8601
      // timestamp; `superseded_by` is the id of the newer entry that replaced
      // this one. Idempotent via IF NOT EXISTS column check so re-running the
      // migration is safe.
      const cols = db.prepare('PRAGMA table_info(memories)').all() as { name: string }[];
      if (!cols.some(c => c.name === 'superseded_at')) {
        db.exec('ALTER TABLE memories ADD COLUMN superseded_at TEXT;');
      }
      if (!cols.some(c => c.name === 'superseded_by')) {
        db.exec('ALTER TABLE memories ADD COLUMN superseded_by TEXT;');
      }
      if (!cols.some(c => c.name === 'kind')) {
        db.exec('ALTER TABLE memories ADD COLUMN kind TEXT;');
      }
      if (!cols.some(c => c.name === 'topics_json')) {
        db.exec('ALTER TABLE memories ADD COLUMN topics_json TEXT;');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_memories_superseded_at ON memories(superseded_at);');
      db.exec('CREATE INDEX IF NOT EXISTS idx_memories_kind ON memories(kind);');
    },
  },
  {
    version: 15,
    up: (db) => {
      // Add compaction_status column for AGT-302. Nullable — null means
      // compaction has not yet been attempted for this entry. Valid values:
      //   null                  — not yet attempted
      //   'queued'              — entry is in the compaction queue
      //   'running'             — compaction pipeline is actively processing
      //   'completed'           — compaction succeeded (compacted entry exists)
      //   'permanently_skipped' — 4 consecutive retries all failed; entry
      //                           stays raw until explicitly re-queued via
      //                           `think compaction retry` (TODO: AGT future ticket)
      //
      // Idempotent via PRAGMA table_info guard — safe to re-run.
      const cols = db.prepare('PRAGMA table_info(memories)').all() as { name: string }[];
      if (!cols.some(c => c.name === 'compaction_status')) {
        db.exec('ALTER TABLE memories ADD COLUMN compaction_status TEXT;');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_memories_compaction_status ON memories(compaction_status);');
    },
  },
  {
    version: 16,
    up: (db) => {
      // Mirrors the v7 origin_peer_id rollout for memories and v10 for retros.
      // AGT-253: adds attribution to long_term_events so the push filter can
      // prevent pulled rows from being re-emitted into the local peer's
      // long-term bucket on the next push.
      db.exec('ALTER TABLE long_term_events ADD COLUMN origin_peer_id TEXT;');
      db.exec('CREATE INDEX IF NOT EXISTS idx_lte_origin_peer_id ON long_term_events(origin_peer_id);');

      // Eager backfill of pre-v16 rows to the local peer. Pre-v16 there was
      // no cross-peer ingestion signal for long_term_events, so every existing
      // row is genuinely-local and this assignment is correct. Any peer that
      // had already pulled foreign LT events before v16 will have those rows
      // mis-attributed to local — the next push will re-emit them once, then
      // the origin_peer_id filter clamps re-emission to zero. v7 (memories)
      // and v10 (retros) both accepted this single-burst as unavoidable.
      const peerId = getPeerId();
      db.prepare('UPDATE long_term_events SET origin_peer_id = ? WHERE origin_peer_id IS NULL').run(peerId);
    },
  },
  {
    version: 17,
    up: (db) => {
      // Per-cortex write-ahead log for L1 (JSONL on the cortex branch).
      //
      // Background: handleSync used to append directly to the working tree
      // (`<repoPath>/<cortex>/000NNN.jsonl`) and rely on the push-debouncer
      // to commit 500ms later. That left the tree dirty across the debounce
      // window, and a concurrent sync to a *different* cortex would fail in
      // `git switch -- <other>` with "Your local changes to the following
      // files would be overwritten by checkout". AGT-437 fixed the
      // surface-level `switch -c` non-idempotence but the underlying race
      // (#65 root cause) remained.
      //
      // The fix moves all working-tree mutation into the push-debouncer
      // behind a global async mutex. handleSync now records the JSONL line
      // here transactionally with the L2 memories insert; the debouncer
      // drains pending rows per cortex, appends to the page file, commits,
      // pushes, then deletes the rows.
      //
      // Crash safety: rows persist across daemon restarts, so an entry that
      // landed in L2 but never made it to L1 (daemon died mid-debounce) is
      // replayed at boot.
      //
      // Schema:
      //   id          AUTOINCREMENT — FIFO ordering for the drain.
      //   entry_id    The uuidv7 of the entry. Kept for debug/log only;
      //               the line itself is the source of truth for L1.
      //   line        Full JSONL line as written to L1 (no trailing newline).
      //   created_at  ISO-8601 timestamp the row was enqueued. Debug-only.
      db.exec(`
        CREATE TABLE IF NOT EXISTS l1_outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entry_id TEXT NOT NULL,
          line TEXT NOT NULL,
          created_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 18,
    up: (db) => {
      // AGT-455: retro near-duplicate fold counter on the L2 memories table.
      //
      // The write-time quality gate (M1 of iterative-learning-v2) folds a new
      // retro whose embedding is >= 0.95 cosine to an existing retro in the
      // same cortex into the existing row by incrementing this counter, rather
      // than inserting a near-identical row. This mirrors the `occurrences`
      // column on the separate `retros` table (cross-peer dedup, migration 8),
      // but applies to the sync-write path where retros land in `memories`
      // with kind='retro'.
      //
      // Nullable, no default: only retro rows ever carry a value. A retro row
      // is created with occurrences=1 by the sync handler; memory/event rows
      // leave it NULL and are unaffected. Idempotent via PRAGMA table_info.
      const cols = db.prepare('PRAGMA table_info(memories)').all() as { name: string }[];
      if (!cols.some(c => c.name === 'occurrences')) {
        db.exec('ALTER TABLE memories ADD COLUMN occurrences INTEGER;');
      }
    },
  },
  {
    version: 19,
    up: (db) => {
      // AGT-479: drop the longterm_summary table — long-term summary tier is
      // deprecated in favour of the structured long-term events tier. The DROP
      // is idempotent (IF EXISTS) so cortexes that never had the table are
      // unaffected. Forward-only; no rollback needed per think-cli convention.
      //
      // Warn when a user had actual content so they know where it went and
      // can regenerate via `think long-term backfill` if desired.
      try {
        const row = db.prepare('SELECT content FROM longterm_summary WHERE id = 1').get() as { content: string } | undefined;
        if (row?.content) {
          process.stderr.write(
            'think: removing deprecated long-term summary (superseded by long-term events).\n' +
            '       Run `think long-term backfill` to regenerate structured events from your memories.\n',
          );
        }
      } catch {
        // Table may not exist yet — that is fine; the DROP below handles it.
      }
      db.exec('DROP TABLE IF EXISTS longterm_summary;');
    },
  },
  {
    version: 20,
    up: (db) => {
      // #97: persisted retro dedupe judgments. The curator rebuilds its FTS
      // candidate pairs from every live retro on each run, so without a record
      // of past verdicts a quiescent cortex paid an LLM dedupe call every
      // curation interval, re-judging the same pairs forever.
      //
      // One row per unordered retro pair: retro_a < retro_b (ids sorted), so a
      // pair has exactly one key whichever side the FTS walk found first.
      // hash_a / hash_b are the sha256 of each retro's content at judging
      // time; a pair whose current hashes differ from the stored ones is
      // treated as unjudged and re-enters the candidate set. `equivalent`
      // records the verdict (1/0) for both outcomes — a not-equivalent pair
      // is the one that used to be re-sent every run.
      //
      // Local-only curator state: never synced, safe to drop and rebuild (the
      // worst case is one re-judgment of each live pair).
      db.exec(`
        CREATE TABLE IF NOT EXISTS retro_dedupe_judgments (
          retro_a TEXT NOT NULL,
          retro_b TEXT NOT NULL,
          hash_a TEXT NOT NULL,
          hash_b TEXT NOT NULL,
          equivalent INTEGER NOT NULL,
          judged_at TEXT NOT NULL,
          PRIMARY KEY (retro_a, retro_b)
        ) STRICT;
      `);
    },
  },
  {
    version: 21,
    up: (db) => {
      // AGT-2331: memory tombstones (`think forget`). One row per forgotten
      // memory id. A forget records every id the memory can be keyed under on
      // any peer (its own id plus the content-derived id the git/fs/hub
      // adapters key pulled copies on), all sharing one `tombstone_seq` so the
      // push side can re-assemble them into a single tombstone line.
      //
      //   id              forgotten memory id — every sync ingest path checks
      //                   this table and refuses to re-insert a listed id.
      //   tombstone_seq   local monotonic counter; the fs/hub adapters push
      //                   tombstones with tombstone_seq > their push cursor.
      //   forgotten_at    ISO-8601 time of the forget.
      //   author          who forgot it (label only, like memories.author).
      //   origin_peer_id  peer that issued the forget, as carried on the line
      //                   (informational; it is client-supplied).
      //   local           1 only for tombstones `think forget` created on
      //                   this machine. Adapters push only local=1 rows, so a
      //                   pulled tombstone is never re-emitted — even one
      //                   that claims this peer's id.
      //
      // Unlike the rest of L2 this table is not purely derived from L1: the
      // hub/fs adapters receive tombstones that never touch L1. It holds ids
      // only (never content), and `reindex --force` leaves it in place.
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_tombstones (
          id TEXT PRIMARY KEY NOT NULL,
          tombstone_seq INTEGER NOT NULL,
          forgotten_at TEXT NOT NULL,
          author TEXT,
          origin_peer_id TEXT,
          local INTEGER NOT NULL DEFAULT 0
        ) STRICT;
      `);
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_memory_tombstones_seq ON memory_tombstones(tombstone_seq);',
      );
    },
  },
  {
    version: 22,
    up: (db) => {
      // think-cli#120: why a memory's compaction was given up on.
      //   compaction_skip_reason  'retries-exhausted' | 'content-fault', set
      //                           together with compaction_status =
      //                           'permanently_skipped'. NULL on rows skipped
      //                           before this migration (reason not recorded).
      // `think compaction retry --reason` filters on it. The status column
      // also gains the value 'deferred' (provider unreachable; the entry is
      // waiting, not failed) — it is plain TEXT, so no DDL is needed for that.
      const cols = db.prepare("PRAGMA table_info('memories')").all() as { name: string }[];
      if (!cols.some(c => c.name === 'compaction_skip_reason')) {
        db.exec('ALTER TABLE memories ADD COLUMN compaction_skip_reason TEXT;');
      }

      // think-cli#121: supersessions a compaction proposed but did not apply
      // (`think compaction backfill --no-apply-supersedes`). Local review
      // state, like `superseded_at` itself: never synced, never in L1.
      //   target_id      the entry that would be hidden from recall
      //   superseded_by  the compacted entry that would replace it
      //   raw_id         the raw entry whose compaction proposed it
      //   proposed_at    ISO-8601
      // A row is deleted when the proposal is applied or discarded.
      db.exec(`
        CREATE TABLE IF NOT EXISTS supersession_proposals (
          target_id TEXT NOT NULL,
          superseded_by TEXT NOT NULL,
          raw_id TEXT NOT NULL,
          proposed_at TEXT NOT NULL,
          PRIMARY KEY (target_id, superseded_by)
        ) STRICT;
      `);
    },
  },
  {
    version: 23,
    up: (db) => {
      // think-cli#128: bulk soft deletes (`think delete` with selectors) and
      // their undo. One L1 line names many entries, so a peer needs to know
      // which entries a batch covered to restore them later. Built from the
      // `delete-batch` / `restore-batch` lines this peer wrote or pulled; a
      // `think reindex` rebuilds it from L1.
      //   delete_batches         one row per batch
      //     deleted_at    the batch's delete time: what members' deleted_at is
      //                   set to, and what a restore matches on. '' for a
      //                   batch known only from its restore line.
      //     selector      what was selected, as text, for `--batches`
      //     restored_at   set once the batch has been restored
      //   delete_batch_members   the entry ids a batch covers
      db.exec(`
        CREATE TABLE IF NOT EXISTS delete_batches (
          batch_id TEXT PRIMARY KEY,
          deleted_at TEXT NOT NULL,
          author TEXT,
          origin_peer_id TEXT,
          selector TEXT,
          restored_at TEXT
        ) STRICT;
      `);
      db.exec(`
        CREATE TABLE IF NOT EXISTS delete_batch_members (
          batch_id TEXT NOT NULL,
          id TEXT NOT NULL,
          PRIMARY KEY (batch_id, id)
        ) STRICT, WITHOUT ROWID;
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_delete_batch_members_id ON delete_batch_members(id);');
    },
  },
  {
    version: 24,
    up: (db) => {
      // AGT-2836 (think 4.0, D-5/D-6/D-31): tags. A tag is one row — one
      // search attached to one memory; a memory can carry many tags. Tags
      // live here beside the memories and never modify them.
      //
      //   id               local rowid
      //   query            the search text, as given
      //   embedding        that text embedded once, as a whole (Float32 BLOB)
      //   embedding_model  the model that produced `embedding`, so a model
      //                    change can tell stale rows apart
      //   memory_id        the tagged memory's id. No foreign key on purpose:
      //                    `reindex --force` drops and rebuilds `memories`
      //                    under the same ids, and the tags must survive it.
      //   created_at       ISO-8601 time the tag was written
      //   source           'live' (tagged in a session) or 'backfill'
      //
      // Local only: tags never leave the machine (D-31). No sync, push, pull
      // or L1 path reads or writes this table, nothing derives it from L1,
      // and `reindex --force` leaves it in place. `think recall` reads it
      // only when `recall.tagBoost` is set, to order its matches, and never
      // writes it (D-3). tests/invariants/tags-table-references.test.ts enforces
      // which files may touch it.
      db.exec(`
        CREATE TABLE IF NOT EXISTS tags (
          id INTEGER PRIMARY KEY,
          query TEXT NOT NULL,
          embedding BLOB NOT NULL,
          embedding_model TEXT NOT NULL,
          memory_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('live', 'backfill'))
        ) STRICT;
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_tags_memory_id ON tags(memory_id);');
    },
  },
  {
    version: 25,
    up: (db) => {
      // AGT-2856 (think 4.0, D-1/D-28/D-37): every hide is reverted. 4.0 hides
      // nothing, so no memory stays marked superseded and the hide proposals
      // a compaction held for review (`compaction.supersedes = hold`) are
      // discarded: nobody is asked to review them.
      //
      // Both are local index state on this machine only — never in L1, never
      // synced — so the revert is local too: `sync_version` is left alone and
      // nothing is queued for push. No memory row is deleted; only the two
      // columns are cleared and the proposal rows dropped. It runs inside the
      // migration runner's transaction, so an interrupted upgrade leaves the
      // index exactly as it was and the next open runs it again.
      //
      // Hidden entries whose embeddings were cleared while hidden (the old
      // embedding-prune Tier 1) are re-embedded by the daemon in the
      // background (daemon/embedding-backfill.ts), not here: embedding needs
      // the model, and a migration must stay quick and synchronous.
      db.exec(
        'UPDATE memories SET superseded_at = NULL, superseded_by = NULL ' +
        'WHERE superseded_at IS NOT NULL OR superseded_by IS NOT NULL',
      );
      db.exec('DELETE FROM supersession_proposals');
    },
  },
  {
    version: 26,
    up: (db) => {
      // AGT-2860 (think 4.0, D-32): retros are retired. Every stored retro
      // becomes an ordinary memory, so recall returns it as one. Its content
      // and topics (the `repo:<context>` tag) are untouched; only `kind`
      // changes. The original L1 lines still say `retro` — they are history
      // and are never rewritten — and every path that copies a line into the
      // index (pull loop, outbox replay, reindex) stores it as `memory`.
      //
      // Local index state only: `sync_version` is left alone and nothing is
      // queued for push. Soft-deleted rows are converted too, so a later
      // restore brings back a memory, not a retro.
      db.exec("UPDATE memories SET kind = 'memory' WHERE kind = 'retro'");
    },
  },
];

/** Returns the per-cortex SQLite connection (holds engrams, memories, and sync_cursors tables) */
export function getCortexDb(cortexName: string): DatabaseSync {
  const cached = dbs.get(cortexName);
  if (cached) return cached;

  ensureThinkDirs();
  ensureCortexParentDirs(cortexName);

  const dbPath = getIndexDbPath(cortexName);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');

  runMigrations(db, migrations);

  dbs.set(cortexName, db);
  return db;
}

export function closeCortexDb(cortexName: string): void {
  const db = dbs.get(cortexName);
  if (db) {
    db.close();
    dbs.delete(cortexName);
  }
}

export function closeAllCortexDbs(): void {
  for (const [name, db] of dbs) {
    db.close();
    dbs.delete(name);
  }
}

/**
 * Enumerate cortex names by walking `<indexDir>/**\/*.db` on disk. Used at
 * daemon boot to discover which cortices need an outbox-drain notify (see
 * `daemon/index.ts`), by the embedding-prune loop, and by `think cortex list`
 * — anywhere that needs a name list without opening every DB.
 *
 * The walk MUST be recursive: `sanitizeName()` deliberately permits `/` in
 * cortex names (e.g. "cortex/engineering" → `<index>/cortex/engineering.db`,
 * see `ensureCortexParentDirs()`), and names may have any number of segments,
 * so a flat readdir — or even a one-level walk — silently hides them. That
 * was exactly the bug in #78: slash-named cortexes were invisible to the
 * prune loop and boot-time outbox replay.
 *
 * Returns names in stable lexical order: the path relative to `getIndexDir()`
 * minus the `.db` suffix, with separators normalized to `/` so Windows
 * callers see the same names `sanitizeName()` accepted.  Returns `[]` if the
 * index directory doesn't exist yet (fresh install before any
 * `cortex create`).
 *
 * Assumption: `getIndexDir()` contains ONLY per-cortex DB files written via
 * `getIndexDbPath()`. SQLite WAL sidecars (`*.db-wal`, `*.db-shm`) end with
 * `-wal`/`-shm` so the `.db` extension check already excludes them; anything
 * else (stray files, empty subdirs) is skipped. No non-cortex artifacts are
 * written into this directory by the codebase as of this writing — if that
 * changes, tighten this filter accordingly.
 */
export function listKnownCortexes(): string[] {
  const indexDir = getIndexDir();
  const names: string[] = [];

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // missing/unreadable dir — treat as empty rather than throwing
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Plain directories only — following symlinked dirs risks cycles and
        // escaping the index tree, and nothing in the codebase creates them.
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.db')) {
        names.push(
          path.relative(indexDir, full).slice(0, -'.db'.length).split(path.sep).join('/'),
        );
      }
    }
  };

  walk(indexDir);
  return names.sort();
}

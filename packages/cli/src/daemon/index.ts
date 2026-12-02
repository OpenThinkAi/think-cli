/**
 * think daemon entry point — AGT-278 scaffold + AGT-279 Unix socket server
 *                            + AGT-281 PID file with stale-detection
 *                            + AGT-283 graceful shutdown with drain
 *                            + AGT-286 sync RPC endpoint
 *
 * Responsibilities:
 *  - Write startup log to ~/.think/daemon.log (or stderr when --foreground)
 *  - Install SIGTERM / SIGINT handlers that log and exit cleanly
 *  - Bind a net.Server on ~/.think/daemon.sock (Unix) or localhost TCP (Windows)
 *  - EADDRINUSE stale-socket detection: connect-test → unlink + rebind if dead,
 *    exit cleanly if alive
 *  - chmod socket to 0600 immediately after bind, before accepting connections
 *  - Log each incoming connection at debug level; hand off to handleConnection()
 *  - On shutdown: stop accepting new connections → drain in-flight requests
 *    (up to 5s timeout, force-close after) → close server → unlink socket +
 *    PID files → exit 0
 *  - AGT-281: Write PID to ~/.think/daemon.pid (0600) after socket bind;
 *    stale-PID detection on startup; remove PID file on clean shutdown
 *  - AGT-283: shutdown RPC method triggers the same graceful sequence.
 *    process.on('exit') provides last-ditch cleanup for unexpected exits.
 *  - AGT-286: sync RPC method writes to L1 and L2.
 *
 * The daemon picks up nothing for compaction: not at start, not on a timer
 * (think 4.0, AGT-2853). The compaction worker only runs entries a person
 * asks for by hand (`think compaction retry` / `think compaction backfill`).
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackageVersion } from '../lib/version.js';
import { getConfig } from '../lib/config.js';
import { getThinkDir, getDaemonSocketPath } from '../lib/paths.js';
import { getDaemonPidPath, isDaemonRunning, removePidFile } from '../lib/daemon-status.js';
import { reapStaleLaunchAgents } from '../lib/launch-agent.js';
import { DEFAULT_DAEMON_TCP_PORT } from '../lib/daemon-constants.js';
import { parseLineFraming, dispatchRequest } from './protocol.js';
import { handleSync } from './sync-handler.js';
import { handleDelete, handleForget } from './delete-handler.js';
import { handleTag } from './tag-handler.js';
import { handleAbout } from './about-handler.js';
import { handleDeleteBatches, handleDeleteBulk, handleDeleteRestore } from './delete-bulk-handler.js';
import { handleRetroMigrate } from './retro-migrate-handler.js';
import { handleStatus } from './status.js';
import { compactionQueue, resetInterruptedCompactions } from './compaction/queue.js';
import { resolveSupersedesMode, retiredBackfillKeysSet } from '../lib/compaction-config.js';
import {
  handleCompactionBackfillPlan,
  handleCompactionRetry,
  handleCompactionRunOne,
} from './compaction/handlers.js';
import { pushDebouncer } from './push-debouncer.js';
import { indexPendingOutboxEntries } from './outbox-index.js';
import { migrateStrandedEngrams } from '../lib/engram-migration.js';
import { recordHealAction } from '../lib/heal-summary.js';
import { runTeamApply } from '../lib/team-apply.js';
import { sanitizeForLog } from '../lib/sanitize.js';
import { getCortexDb, listKnownCortexes } from '../db/engrams.js';
import { backfillActivitySeqIfNeeded } from '../db/activity-seq.js';
import { runEmbedModelChecks } from './embed-model-check.js';
import { warmupEmbedModel, EMBEDDING_MODEL_NAME } from '../lib/embed.js';
import { startProxySubscribe } from './proxy-subscribe.js';
import { startPullLoop, notifyCliCall } from './pull-loop.js';
import { startCurationLoop } from './curation-loop.js';
import { startEmbeddingPruneLoop } from './embedding-prune-loop.js';
import { startEmbeddingBackfill } from './embedding-backfill.js';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function getDaemonLogPath(): string {
  return path.join(getThinkDir(), 'daemon.log');
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface DaemonOptions {
  /**
   * Unix domain socket path. Used on macOS/Linux. Ignored on Windows, which
   * binds localhost TCP instead (port from `config.daemon.tcpPort`, default
   * DEFAULT_DAEMON_TCP_PORT). Callers should still pass a sensible path so the field carries
   * one consistent value across platforms.
   */
  socketPath: string;
  foreground: boolean;
}

// ---------------------------------------------------------------------------
// PID file helpers (AGT-281)
// ---------------------------------------------------------------------------

/**
 * Write `process.pid` to `pidPath` with 0600 permissions.
 * Creates the directory if needed. Throws on failure.
 */
function writePidFile(pidPath: string): void {
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  fs.writeFileSync(pidPath, String(process.pid) + '\n', { encoding: 'utf8', mode: 0o600 });
}

/**
 * On startup, check for an existing PID file using isDaemonRunning().
 * If a live daemon is already running, writes an error and returns false so the
 * caller can exit. If the recorded process is dead (stale), removes the file
 * and returns true so the caller can overwrite it. This should be unreachable
 * because the socket-bind check (AGT-279) fires first, but we defend here
 * for race conditions.
 *
 * Derives the PID file path via getDaemonPidPath() — matching isDaemonRunning()
 * so both functions always operate on the same file.
 */
function checkExistingPidFile(writeLine: (msg: string) => void): boolean {
  const pidPath = getDaemonPidPath();
  const status = isDaemonRunning();

  if (!status.running && !status.stale) {
    // No PID file → proceed
    return true;
  }

  if (status.running) {
    // Process is alive — another daemon is running.
    process.stderr.write(
      `error: another daemon is already running (pid=${status.pid}, detected via PID file). ` +
      `Kill the existing process or remove ${pidPath}.\n`,
    );
    return false;
  }

  // stale: true — process is dead → remove and overwrite
  if (status.pid !== undefined) {
    writeLine(`stale PID file detected (pid=${status.pid} is dead) — overwriting`);
  } else {
    writeLine(`stale PID file detected (corrupt content) — overwriting`);
  }
  removePidFile(pidPath);
  return true;
}

// ---------------------------------------------------------------------------
// Stale-socket detection
// ---------------------------------------------------------------------------

/**
 * Returns true if a live daemon is accepting connections on `socketPath`.
 * Tries to connect; on ECONNREFUSED/ENOENT/timeout returns false.
 * 1500 ms timeout — loaded systems can be slow to accept; the connect-test
 * gates whether we unlink a socket, so a false-negative here would destroy
 * a live daemon's socket. Err on the side of waiting.
 */
function isSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const client = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      client.destroy();
      resolve(false);
    }, 1500);
    client.on('connect', () => {
      clearTimeout(timer);
      client.destroy();
      resolve(true);
    });
    client.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function runDaemon(options: DaemonOptions): Promise<void> {
  // Resolve version before opening the log so failures are visible.
  let version: string;
  try {
    version = readPackageVersion();
  } catch {
    version = '0.0.0';
  }

  const logPath = getDaemonLogPath();
  let logFd: number | null = null;

  if (!options.foreground) {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      logFd = fs.openSync(logPath, 'a');
    } catch {
      process.stderr.write(`[think daemon] could not open log file ${logPath}, falling back to stderr\n`);
    }
  }

  function writeLine(msg: string): void {
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    if (options.foreground || logFd === null) {
      process.stderr.write(line);
    }
    if (logFd !== null) {
      try { fs.writeSync(logFd, line); } catch { /* best-effort */ }
    }
  }

  function closeLog(): void {
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch { /* ignore */ }
      logFd = null;
    }
  }

  writeLine(`think daemon starting (pid=${process.pid}, version=${version})`);

  // ---------------------------------------------------------------------------
  // PID file — stale detection before bind (AGT-281)
  // ---------------------------------------------------------------------------

  const pidPath = getDaemonPidPath();

  const pidCheckOk = checkExistingPidFile(writeLine);
  if (!pidCheckOk) {
    closeLog();
    process.exit(1);
  }

  // ---------------------------------------------------------------------------
  // Resolve bind address
  // ---------------------------------------------------------------------------

  const isWindows = process.platform === 'win32';
  let socketPath: string | null = null;
  let tcpPort: number | null = null;

  if (isWindows) {
    const config = getConfig();
    tcpPort = config.daemon?.tcpPort ?? DEFAULT_DAEMON_TCP_PORT;
    writeLine(`windows platform: binding TCP localhost:${tcpPort} (socket-path ignored)`);
  } else {
    socketPath = options.socketPath;
    writeLine(`socket-path=${socketPath}`);
  }

  /**
   * User-facing message when another daemon already holds the bind address.
   * Path-specific hint stays actionable even before AGT-285 lands a
   * `think daemon status` subcommand.
   */
  function alreadyRunningMessage(): string {
    if (isWindows && tcpPort !== null) {
      return `error: another daemon is already running (TCP 127.0.0.1:${tcpPort}). Kill the existing process or change config.daemon.tcpPort.\n`;
    }
    return `error: another daemon is already running. Kill the existing process or, if you believe this is stale, remove ${socketPath}.\n`;
  }

  // ---------------------------------------------------------------------------
  // Bind net.Server with EADDRINUSE stale-socket detection
  // ---------------------------------------------------------------------------

  let connectionCount = 0;

  // Counts requests currently being handled. Incremented synchronously before
  // dispatchRequest; decremented in the .finally() microtask (AGT-283 drain).
  let inFlight = 0;

  // The connection handler and daemonMethods (including the shutdown RPC) are
  // wired up after bindServer() completes — shutdown() needs server + pidPath
  // in scope. Create the server without a connection handler for now.
  const server = net.createServer();

  function bindServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      function handleListenError(err: NodeJS.ErrnoException): void {
        if (err.code !== 'EADDRINUSE') {
          reject(err);
          return;
        }

        if (isWindows || socketPath === null) {
          // TCP on Windows: EADDRINUSE means another daemon owns the port.
          process.stderr.write(alreadyRunningMessage());
          closeLog();
          process.exit(1);
        }

        // Unix socket EADDRINUSE: connect-test to distinguish live vs stale.
        writeLine(`EADDRINUSE on ${socketPath} — testing liveness`);
        isSocketAlive(socketPath)
          .then((alive) => {
            if (alive) {
              process.stderr.write(alreadyRunningMessage());
              closeLog();
              process.exit(1);
            }
            // Stale socket from a previous crash — unlink and retry.
            writeLine(`stale socket detected — unlinking ${socketPath} and rebinding`);
            try {
              fs.unlinkSync(socketPath!);
            } catch (unlinkErr: unknown) {
              reject(unlinkErr);
              return;
            }
            tryListen();
          })
          .catch(reject);
      }

      function tryListen(): void {
        server.removeAllListeners('error');
        server.once('error', handleListenError);

        if (isWindows && tcpPort !== null) {
          server.listen(tcpPort, '127.0.0.1', () => resolve());
        } else if (socketPath !== null) {
          server.listen(socketPath, () => {
            // chmod immediately after bind — restricts permissions as soon
            // as possible after the kernel creates the socket inode. The OS
            // creates the file with umask-derived perms first, so a small
            // (microsecond) window exists; chmod failure is hard-fatal so
            // we never accept connections on a permissive socket.
            try {
              fs.chmodSync(socketPath!, 0o600);
            } catch (chmodErr: unknown) {
              try { fs.unlinkSync(socketPath!); } catch { /* best-effort */ }
              reject(new Error(`could not chmod socket to 0600 at ${socketPath}: ${String(chmodErr)}`));
              return;
            }
            resolve();
          });
        } else {
          // Unreachable — `socketPath` is set on non-Windows and `tcpPort`
          // is set on Windows. Guard against future drift.
          reject(new Error('no bind target: neither socketPath nor tcpPort is set'));
        }
      }

      tryListen();
    });
  }

  // ---------------------------------------------------------------------------
  // Startup sequence ordering — bind the listening socket *after* embedding
  // warmup completes. The PID file lands first so a second `think daemon
  // start` racing during warmup can see the daemon process exists and wait
  // for the socket instead of double-spawning.
  //
  // Why bind-after-warmup: if the socket is bound during warmup, any RPC
  // (e.g. `think sync`) connects immediately and its handler awaits the
  // same warmup promise — blowing through the CLI's 30s per-call timeout.
  // Holding the bind until warmup completes routes that wait into the CLI's
  // spawn-or-connect retry loop instead, which is bounded by SPAWN_TIMEOUT_MS
  // (90s, comfortably above the ~30s warmup).
  //
  // v3 README §"Write path (kind=memory)" specifies embed+L2 insert is
  // synchronous with a target of 10–30ms. That target assumes the model is
  // already resident; this ordering is what makes that promise true.
  //
  // If warmup fails (optional dep missing, ONNX ABI break, network error on
  // first download), we log a warning and bind anyway so the daemon comes up
  // in FTS-only mode. The existing FTS fallback in sync-handler handles
  // missing-embed gracefully; callers see a degraded but working daemon.
  // ---------------------------------------------------------------------------

  // PID file goes down first so anyone racing knows a daemon is starting.
  try {
    writePidFile(pidPath);
    writeLine(`pid file written (pid=${process.pid}, path=${pidPath})`);
  } catch (pidErr: unknown) {
    process.stderr.write(`error: could not write PID file at ${pidPath}: ${String(pidErr)}\n`);
    closeLog();
    process.exit(1);
  }

  // ---------------------------------------------------------------------------
  // LaunchAgent reaper (AGT-1301) — self-heal, unconditional
  //
  // Pre-daemon curator/sync LaunchAgents are labelled by a hash of THINK_HOME
  // (lib/launch-agent.ts) and nothing ever removed one. With `think curate`
  // and the daemon-down sync bypass now deleted (AGT-1303), a stranded agent
  // invokes a nonexistent command forever. Reap by label PREFIX so agents
  // installed under *other* THINK_HOMEs on this machine are cleaned up too,
  // not just the one this daemon process happens to be running under.
  // Never fatal: reapStaleLaunchAgents() already no-ops on non-macOS and on a
  // missing/empty directory; the try/catch is defense-in-depth so a future
  // edit there can't take startup down with it.
  // ---------------------------------------------------------------------------
  try {
    const reaped = reapStaleLaunchAgents({ log: writeLine });
    if (reaped.length > 0) {
      writeLine(`launch-agent reap: removed ${reaped.length} stale curate/sync agent(s)`);
      recordHealAction('removedLaunchAgents', reaped.length); // AGT-1307
    }
  } catch (reapErr: unknown) {
    const msg = reapErr instanceof Error ? reapErr.message : String(reapErr);
    writeLine(`launch-agent reap: unexpected error (continuing): ${msg}`);
  }

  // ---------------------------------------------------------------------------
  // Team settings (think-cli#123) — refresh the applied snapshot from the
  // active cortex's team document, if this machine trusted it. Reads local
  // state only (the remote-tracking ref as last fetched; no network), and is
  // never fatal. Done before the compaction scan below so the startup-backfill
  // mode it reads is the current one.
  // ---------------------------------------------------------------------------
  try {
    const team = runTeamApply({ channel: 'daemon' });
    for (const note of team.notes) writeLine(`team-settings: ${note}`);
    for (const warning of team.warnings) writeLine(`team-settings: ${warning}`);
  } catch (teamErr: unknown) {
    const msg = teamErr instanceof Error ? teamErr.message : String(teamErr);
    writeLine(`team-settings: unexpected error (continuing): ${msg}`);
  }

  writeLine(`embed-model: loading ${EMBEDDING_MODEL_NAME}…`);
  try {
    const warmupMs = await warmupEmbedModel();
    writeLine(`embed-model: loaded (${EMBEDDING_MODEL_NAME}, ${warmupMs}ms)`);
  } catch (err: unknown) {
    const msg = (err instanceof Error ? err.message : String(err)).replace(/[\r\n]/g, ' ');
    writeLine(`embed-model: WARN warmup failed — starting in FTS-only mode: ${msg}`);
  }

  const knownCortexes = listKnownCortexes();

  // ---------------------------------------------------------------------------
  // Rescue stranded engram rows — AGT-1302, self-heal, unconditional
  //
  // The v2 `engrams` table still holds every write made by `think sync
  // -d/--context/-e` and by every daemon-unreachable write before AGT-1298.
  // Nothing drains it, and the retired `think curate` deleted the expired ones
  // unevaluated, so this re-submits them through the v3 write path — see
  // lib/engram-migration.ts for the entry model, idempotency and crash safety.
  //
  // Ordering is load-bearing:
  //   * AFTER the embed warmup — every rescued entry needs an embedding, and
  //     the model is resident by here.
  //   * BEFORE indexPendingOutboxEntries, so a rescued entry that somehow
  //     lacks its L2 row is picked up in the same boot rather than a later one.
  //   * BEFORE the socket is bound, so the first recall after the upgrade
  //     already sees the rescued entries — and before the drain scheduled
  //     below, which deletes outbox rows once pushed.
  //   * BEFORE anything that prunes engrams. Since AGT-1303 deleted `think
  //     curate` and its prune, nothing prunes the table at all — but keep the
  //     ordering: it is what makes "no unmigrated row is ever deleted" a
  //     property of this function's position rather than of a caller's care.
  //
  // Deliberately NOT gated on `config.paused`: pause suppresses new event
  // creation by the CLI, it does not mean "leave a year of decisions
  // stranded in a table that is about to be deleted".
  //
  // Idempotent and cheap once done — the scan is driven by rows that have not
  // been stamped, so a normal start is one empty SELECT per cortex. Never
  // fatal: migrateStrandedEngrams reports per-cortex errors rather than
  // throwing, and the try/catch is defense-in-depth.
  // ---------------------------------------------------------------------------
  try {
    const migration = await migrateStrandedEngrams({ cortexes: knownCortexes, log: writeLine });
    const { events, memories, skippedSubscribe, failed } = migration.totals;
    const rescued = events + memories;
    if (rescued > 0) {
      writeLine(
        `engram-migration: rescued ${rescued} stranded ${rescued === 1 ? 'entry' : 'entries'} ` +
          `(${events} ${events === 1 ? 'event' : 'events'}, ` +
          `${memories} ${memories === 1 ? 'memory' : 'memories'})` +
          (skippedSubscribe > 0
            ? `, skipped ${skippedSubscribe} subscribe ${skippedSubscribe === 1 ? 'row' : 'rows'}`
            : '') +
          (failed > 0
            ? `, ${failed} ${failed === 1 ? 'row' : 'rows'} deferred to the next start`
            : ''),
      );
      recordHealAction('migratedRows', rescued); // AGT-1307
    }
  } catch (migrateErr: unknown) {
    const msg = sanitizeForLog(migrateErr instanceof Error ? migrateErr.message : String(migrateErr));
    writeLine(`engram-migration: unexpected error (continuing): ${msg}`);
  }

  // ---------------------------------------------------------------------------
  // Index entries written while the daemon was down — AGT-1298
  //
  // `think sync` / `event` / `retro` with the daemon unreachable enqueue their
  // L1 line to the cortex's `l1_outbox` and nothing else: a short-lived CLI
  // process cannot afford to load the embedding model, and an L2 row without
  // an embedding is not recallable. Here — with the model resident and BEFORE
  // the socket is bound — each such row is embedded and inserted into L2, so
  // the first recall after `think daemon start` already sees those writes.
  //
  // Ordered ahead of the bind deliberately: binding first would open a window
  // where a recall answers without the offline writes. The cost is one embed
  // per pending offline entry (normally none — the daemon's own outbox rows
  // already have their L2 row and are skipped).
  //
  // Must also run BEFORE the drain scheduled below: the push-debouncer deletes
  // outbox rows once it has pushed them.
  // ---------------------------------------------------------------------------

  try {
    await indexPendingOutboxEntries(knownCortexes, writeLine);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    writeLine(`outbox-index: startup indexing failed (continuing): ${msg}`);
  }

  // Now safe to accept connections — model is resident (or fallback logged).
  try {
    await bindServer();
  } catch (bindErr: unknown) {
    process.stderr.write(`error: could not bind daemon socket: ${String(bindErr)}\n`);
    try { removePidFile(pidPath); } catch { /* best-effort */ }
    closeLog();
    process.exit(1);
  }

  if (isWindows && tcpPort !== null) {
    writeLine(`think daemon ready (tcp=127.0.0.1:${tcpPort})`);
  } else {
    writeLine(`think daemon ready (socket=${socketPath})`);
  }

  // ---------------------------------------------------------------------------
  // Compaction worker (AGT-299)
  //
  // Start the serial worker loop so an entry a person asks for by hand
  // (`think compaction retry` / `think compaction backfill`) still runs. Nothing is enqueued
  // automatically: no write, no start-up scan, no timer (AGT-2853).
  // ---------------------------------------------------------------------------

  compactionQueue.start();

  // ---------------------------------------------------------------------------
  // L1 outbox replay on boot
  //
  // handleSync inserts L2 row + `l1_outbox` row transactionally; the
  // push-debouncer drains the outbox under a global mutex (see
  // push-debouncer.ts:_executeLock for the cross-cortex race the outbox
  // pattern eliminates). If the daemon crashed between an outbox insert and
  // the debouncer's next fire, the L1 file write never happened — the entry
  // exists in L2 but is missing from the JSONL page that cross-machine sync
  // replicates.
  //
  // Fire one `notify()` per cortex with pending rows so the debouncer drains
  // them at startup. Empty outboxes skip the cycle cheaply (the `git add`
  // step finds nothing staged and the function returns early).
  //
  // Best-effort: any DB error during the scan is logged but does not block
  // daemon startup. The next regular write to that cortex would trigger a
  // notify() and drain the stragglers along with the new entry.
  //
  // Rows the CLI enqueued while the daemon was down were already indexed into
  // L2 above (AGT-1298); this loop is what gets them into the L1 page.
  // ---------------------------------------------------------------------------

  for (const cortex of knownCortexes) {
    try {
      const db = getCortexDb(cortex);
      const row = db.prepare('SELECT COUNT(*) AS n FROM l1_outbox').get() as { n: number };
      if (row.n > 0) {
        writeLine(`outbox: ${row.n} pending row(s) for cortex '${cortex}' — scheduling drain`);
        pushDebouncer.notify(cortex);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      writeLine(`outbox replay: could not scan cortex '${cortex}': ${msg}`);
    }
  }

  const activeCortex = getConfig().cortex?.active;

  // ---------------------------------------------------------------------------
  // Activity-seq backfill on startup (AGT-292 AC #2)
  //
  // Before serving any requests, check the active cortex for rows with a NULL
  // activity_seq (e.g. after upgrade from v2, or after a partial reindex).
  // backfillActivitySeqIfNeeded is a no-op when all rows are already stamped.
  //
  // Wrapped in try/catch: if recomputeActivitySeq fails (schema mismatch,
  // DB corruption, etc.), the daemon logs the error and continues rather than
  // crashing before it can serve a single request.
  // ---------------------------------------------------------------------------

  if (activeCortex) {
    try {
      backfillActivitySeqIfNeeded(activeCortex, writeLine);
    } catch (backfillErr: unknown) {
      const msg = backfillErr instanceof Error ? backfillErr.message : String(backfillErr);
      writeLine(`activity_seq backfill for cortex '${activeCortex}' failed (continuing without backfill): ${msg}`);
    }
    // Clear the compaction statuses a previous daemon left behind
    // (think-cli#120) so nothing reads as queued or running for good. Nothing
    // is re-queued and nothing is scanned for: the daemon no longer picks up
    // entries for compaction at start or on a timer (AGT-2853).
    const reset = resetInterruptedCompactions(activeCortex);
    const cleared = reset.running + reset.deferred + reset.queued;
    if (cleared > 0) {
      writeLine(
        `startup: cleared stale compaction status on ${cleared} entries in cortex ` +
        `'${sanitizeForLog(activeCortex)}'; nothing re-queued. ` +
        'Compact them by hand with: think compaction backfill',
      );
    }
  }

  // A bad `compaction.supersedes` (still live for hand-run compaction) is
  // reported once, with what is used instead (think-cli#133). The backfill
  // settings no longer do anything (AGT-2853); say so when one is set rather
  // than let it turn off silently.
  try {
    const compactionConfig = getConfig().compaction;
    for (const problem of resolveSupersedesMode(compactionConfig).problems) {
      writeLine(`[ERROR] config: ${problem}`);
    }
    for (const key of retiredBackfillKeysSet(compactionConfig)) {
      writeLine(
        `config: compaction.${key} no longer does anything (think 4.0); ` +
        'the daemon compacts nothing by itself. Compact by hand with: think compaction backfill',
      );
    }
  } catch {
    // An unreadable config was already reported elsewhere; nothing to add.
  }

  // ---------------------------------------------------------------------------
  // Embedding model version check — AGT-277
  //
  // For each known cortex, check whether the stored embedding_model matches the
  // current EMBEDDING_MODEL_NAME. If it differs (or if no embeddings exist yet),
  // trigger a full reindex. While reindexing, the recall endpoint returns a
  // transient "reindexing" error for that cortex; other cortexes continue serving.
  //
  // This runs as a fire-and-forget Promise after the server is ready so the
  // daemon can accept connections immediately. The reindex itself is awaited
  // per-cortex inside runEmbedModelChecks so that cortexes are processed
  // serially and the per-cortex busy flag is cleared before the next cortex
  // starts. Failures are logged but do not crash the daemon.
  // ---------------------------------------------------------------------------

  const embedModelChecks: Promise<unknown> = activeCortex
    ? runEmbedModelChecks([activeCortex], writeLine).catch((err: unknown) => {
      const msg = (err instanceof Error ? err.message : String(err)).replace(/[\r\n]/g, ' ');
      writeLine(`embed-model-check: unexpected error: ${msg}`);
    })
    : Promise.resolve();

  // ---------------------------------------------------------------------------
  // Embedding backfill — AGT-2856 (think 4.0)
  //
  // Upgrading reverts every hide (migration v25), and entries hidden for more
  // than 14 days under 3.x had their embeddings cleared. Embed every live
  // memory with no embedding, in the background, once the model check above
  // has finished. Interruptible: stopped on shutdown, resumed next start.
  // ---------------------------------------------------------------------------

  const embeddingBackfillHandle = startEmbeddingBackfill(embedModelChecks, activeCortex ?? null);

  // ---------------------------------------------------------------------------
  // Pull loop — active/idle git-fetch polling per cortex (AGT-310)
  //
  // Start a per-cortex background poll loop alongside the push-debouncer and
  // compaction queue. The loop runs forever until `pullLoopHandle.stop()` is
  // called in shutdown.
  // ---------------------------------------------------------------------------

  let pullLoopHandle: { stop(): void } | null = null;

  if (activeCortex) {
    try {
      pullLoopHandle = startPullLoop(activeCortex, writeLine);
      writeLine(`[pull-loop:${activeCortex}] started`);
    } catch (pullErr: unknown) {
      const msg = pullErr instanceof Error ? pullErr.message : String(pullErr);
      writeLine(`WARN: could not start pull loop for cortex '${activeCortex}': ${msg}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Proxy-subscribe WS client (AGT-311)
  //
  // If config.proxy.url is set, connect to the proxy and listen for push
  // notifications. The callback is a no-op for now; a follow-up will wire it
  // to trigger an immediate pull on the matching cortex (AGT-310 path).
  // Falls back silently to polling if the proxy is unreachable.
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Curation loop — scheduled retro curation per repo cortex (AGT-462)
  //
  // Runs the merge → promote → relegate passes that `think curate-retros`
  // performs, on a configurable cadence (cortex.curationIntervalHours; 0
  // disables), for every local repo cortex except the personal work-log cortex.
  // The loop self-guards against errors and never fires on boot.
  // ---------------------------------------------------------------------------

  const curationLoopHandle = startCurationLoop();

  // ---------------------------------------------------------------------------
  // Embedding prune loop — automatic disk/RAM reclamation per cortex.
  //
  // Clears stale, locally-rebuildable embedding BLOBs (tombstoned rows) and
  // VACUUMs reclaimed space, on a
  // configurable cadence (cortex.pruneIntervalHours; 0 disables). Fires shortly
  // after boot so pruning "just happens" after a `think update`. Self-guards
  // against errors and never crashes the daemon.
  // ---------------------------------------------------------------------------

  const embeddingPruneLoopHandle = startEmbeddingPruneLoop();

  const proxySubscribeHandle = startProxySubscribe((_cortex, _commitSha) => {
    // TODO: call triggerImmediatePull(cortex) here once AGT-311 passes the
    // cortex name through to the callback (the exported pull-loop function
    // exists; AGT-311's WS subscriber currently invokes the callback with
    // placeholder args).
  });

  // ---------------------------------------------------------------------------
  // Graceful shutdown (AGT-283)
  //
  // Sequence:
  //   1. Stop accepting new connections (server.close()).
  //   2. Wait up to DRAIN_TIMEOUT_MS for in-flight requests to reach zero.
  //   3. Unlink socket + PID files.
  //   4. Exit 0.
  //
  // The drain is purely counter-based: increment before dispatchRequest,
  // decrement in the finally clause (see handleConnection). If requests are
  // still in-flight after DRAIN_TIMEOUT_MS we force-exit anyway.
  // ---------------------------------------------------------------------------

  const DRAIN_TIMEOUT_MS = 5000;
  const DRAIN_POLL_MS    = 50;

  let shutdownInitiated = false;

  function shutdown(reason: string): void {
    if (shutdownInitiated) return;
    shutdownInitiated = true;

    writeLine(`shutting down (reason=${reason}, inFlightRequests=${inFlight})`);

    // Stop background loops so they don't issue network calls during drain.
    if (pullLoopHandle !== null) {
      pullLoopHandle.stop();
    }
    // Stop the scheduled curation loop (no-op if disabled).
    curationLoopHandle.stop();
    // Stop the scheduled embedding-prune loop (no-op if disabled).
    embeddingPruneLoopHandle.stop();
    // Stop the background embedding backfill at its next row.
    embeddingBackfillHandle.stop();
    // Stop proxy-subscribe WS client (no-op if proxy not configured).
    proxySubscribeHandle.stop();

    // Step 1: stop accepting new connections.
    server.close();

    // Step 2: drain loop — poll inFlight until zero or timeout.
    const deadline = Date.now() + DRAIN_TIMEOUT_MS;

    function drain(): void {
      if (inFlight <= 0 || Date.now() >= deadline) {
        if (inFlight > 0) {
          writeLine(`drain timeout reached; ${inFlight} request(s) still in-flight — force-closing`);
        } else {
          writeLine(`drain complete`);
        }
        // Step 3: unlink socket + PID files.
        if (socketPath !== null) {
          try { fs.unlinkSync(socketPath); } catch { /* already gone */ }
        }
        try { removePidFile(pidPath); } catch { /* best-effort */ }
        closeLog();
        // Step 4: exit.
        process.exit(0);
        return;
      }
      setTimeout(drain, DRAIN_POLL_MS);
    }

    drain();
  }

  // Last-ditch cleanup on any exit — defensive belt in case shutdown was
  // skipped (e.g., uncaught exception, external kill -9 won't hit this but
  // normal exits will).
  process.on('exit', () => {
    if (socketPath !== null) {
      try { fs.unlinkSync(socketPath); } catch { /* already gone */ }
    }
    try { removePidFile(pidPath); } catch { /* best-effort */ }
  });

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));

  // ---------------------------------------------------------------------------
  // shutdown RPC method (AGT-283)
  // ---------------------------------------------------------------------------

  const daemonMethods = new Map<string, (params: Record<string, unknown>) => Promise<unknown> | unknown>([
    [
      'shutdown',
      (_params) => {
        // Respond first, then initiate shutdown on the next tick so the
        // response has a chance to be flushed before the server stops.
        setImmediate(() => shutdown('shutdown-rpc'));
        return 'shutting_down';
      },
    ],
    ['sync', handleSync],
    ['delete', handleDelete],
    ['delete_bulk', handleDeleteBulk],
    ['delete_restore', handleDeleteRestore],
    ['delete_batches', handleDeleteBatches],
    ['forget', handleForget],
    ['tag', handleTag],
    ['about', handleAbout],
    ['compaction_retry', handleCompactionRetry],
    ['compaction_backfill_plan', handleCompactionBackfillPlan],
    ['compaction_run_one', handleCompactionRunOne],
    ['retro_migrate', handleRetroMigrate],
    ['status', handleStatus],
  ]);

  // Wire the connection handler now that daemonMethods and inFlight are in scope.
  server.on('connection', (socket: net.Socket) => {
    connectionCount += 1;
    writeLine(`debug: connection #${connectionCount} accepted (remoteAddress=${socket.remoteAddress ?? 'unix'})`);

    // Drive the async iterator; each iteration yields one parsed request.
    // Errors and malformed lines are handled inside parseLineFraming/dispatchRequest
    // without closing the connection.
    (async () => {
      for await (const request of parseLineFraming(socket)) {
        // Notify the pull loop that CLI activity occurred so it switches to
        // active-mode polling (AGT-310). The cortex is not known at this
        // layer, but notifyCliCall with the active cortex is sufficient for
        // the common single-cortex case. Handlers that know the cortex
        // (e.g. sync) may call notifyCliCall directly with the specific name.
        if (activeCortex) {
          notifyCliCall(activeCortex);
        }

        // Track in-flight count around each dispatch (AGT-283 drain).
        inFlight += 1;
        dispatchRequest(socket, request, daemonMethods).catch(() => {
          // errors are sent as error responses; decrement still required
        }).finally(() => {
          inFlight -= 1;
        });
      }
    })().catch(() => {
      // If the iterator itself throws (socket error etc.), tear down the socket.
      socket.destroy();
    });
  });

  if (options.foreground) {
    // Foreground: attach to stdin so Ctrl-C / EOF work naturally in a terminal.
    process.stdin.resume();
    process.stdin.on('end', () => shutdown('stdin-close'));
  }
}

// ---------------------------------------------------------------------------
// Auto-execute when invoked as a script (#58)
// ---------------------------------------------------------------------------
//
// `spawnDaemon` in lib/daemon-client.ts runs `node <dist/daemon/index.js>` as
// a detached child. Until this block existed, that spawn imported the module
// (registering `runDaemon` as a named export) and then exited — nothing ever
// started serving, and the parent's connect-retry loop silently timed out.
//
// `process.argv[1]` is the script path Node was invoked with. Compare it to
// this module's own resolved filename to detect "was I invoked as a script?"
// without breaking `import { runDaemon } from ...` callers (foreground mode
// in commands/daemon.ts).
//
// `fs.realpathSync` on both sides is required because macOS resolves symlinks
// like `/tmp` → `/private/tmp` in `import.meta.url` but leaves `process.argv[1]`
// unresolved — direct string compare fails for the same physical file.
let _invokedAsScript = false;
if (process.argv[1]) {
  try {
    _invokedAsScript = fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    // If realpath fails (path missing, perms), assume not script-invoked.
  }
}
if (_invokedAsScript) {
  runDaemon({ socketPath: getDaemonSocketPath(), foreground: false }).catch((err) => {
    // Last-resort logging — daemon log helper may not be set up if startup
    // crashed early. stderr captures it for `node <entry> 2>&1` style debugging.
    process.stderr.write(
      `daemon startup failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exit(1);
  });
}

import path from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { BootGuardError, runBootGuards } from './boot.js';
import { buildDefaultRegistry } from './connectors/registry.js';
import { openDb } from './db.js';
import { getProxyPeerId } from './peer-id.js';
import { createScheduler } from './scheduler/index.js';
import { createVault } from './vault/index.js';
import { loadVaultKey } from './vault/key.js';
import { VERSION } from './version.js';
import { getConfig } from '../lib/config.js';
import { describeSkippedLines, ENV_CURATION_GLOSSARY } from '../lib/curation-glossary.js';

export interface RunServeOptions {
  /**
   * Operator-supplied proxy peer-id override (`think serve --peer-id <v>`).
   * Persisted to sqlite so subsequent restarts without the flag pick up
   * the same id. AGT-385.
   */
  peerIdOverride?: string;
}

/**
 * Boot entrypoint for the proxy. Imported lazily from the `think serve`
 * command handler so users who never run `serve` don't pay the hono /
 * @hono/node-server / zod cold-start cost on `think sync`/`think recall`.
 *
 * Pre-AGT-030 this file was the server's `bin` entry and ran `main()` on
 * import. v0.5.0 wraps the same logic in `runServe()` so the CLI command
 * controls the boot lifecycle.
 */
export async function runServe(opts: RunServeOptions = {}): Promise<void> {
  const RAW_DB_PATH = process.env.THINK_DB_PATH ?? './open-think.sqlite';
  // `:memory:` is a SQLite sentinel, not a filesystem path — leave it alone.
  const DB_PATH = RAW_DB_PATH === ':memory:' ? RAW_DB_PATH : path.resolve(RAW_DB_PATH);

  let cfg;
  try {
    cfg = runBootGuards(process.env, { peerIdOverride: opts.peerIdOverride });
  } catch (err) {
    if (err instanceof BootGuardError) {
      console.error(`boot failed: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const vaultKey = loadVaultKey();
  const vault = createVault(vaultKey);

  const db = openDb(DB_PATH);

  // AGT-385: resolve the proxy peer-id once at boot — flag override → wins,
  // persisted row → reuse, else generate + persist. Downstream cortex-writer
  // / curator modules (AGT-384, PE-04) read this off the boot context
  // instead of re-resolving per-write.
  const peerId = getProxyPeerId(db, { override: cfg.peerIdOverride });

  const registry = buildDefaultRegistry();
  const app = createApp({ db, vault, registry });
  const server = serve({ fetch: app.fetch, port: cfg.port });
  console.log(`open-think serve v${VERSION} listening on :${cfg.port}`);
  console.log(`[open-think serve] sqlite at ${DB_PATH}`);
  console.log(`[open-think serve] proxy peer-id: ${peerId}`);
  if (cfg.curationGlossary) {
    console.log(
      `[open-think serve] curation glossary: ${cfg.curationGlossary.entries.length} entries from ${ENV_CURATION_GLOSSARY}`,
    );
    if (cfg.curationGlossary.skipped.length > 0) {
      console.warn(`[open-think serve] ${describeSkippedLines(cfg.curationGlossary.skipped)}`);
    }
  }

  const scheduler = createScheduler({
    db,
    registry,
    vault,
    intervalMs: cfg.pollIntervalSeconds * 1000,
    // undefined → createScheduler's built-in DEFAULT_POLL_TIMEOUT_MS (60s).
    // Raise via THINK_POLL_TIMEOUT_SECONDS for large backfills whose per-poll
    // enrichment exceeds 60s (else the poll times out with no progress).
    pollTimeoutMs: cfg.pollTimeoutMs,
    peerId,
    // Re-read on every tick so an operator running `think cortex
    // switch <new>` against a live proxy takes effect on the next
    // tick without a restart. Returning `null` (no active cortex)
    // skips the drain for the tick instead of throwing — the
    // operator's intent is "I haven't picked a cortex yet", not
    // "this is an error."
    getCortexName: () => getConfig().cortex?.active ?? null,
    // AGT-2894: uncurated rows older than this are deleted on every tick;
    // curated rows lose their payload on every tick regardless.
    eventsRetentionDays: cfg.eventsRetentionDays,
  });
  scheduler.start();
  console.log(`[open-think serve] scheduler tick every ${cfg.pollIntervalSeconds}s`);
  console.log(
    `[open-think serve] event retention: curated payloads cleared after curation; uncurated rows ${
      cfg.eventsRetentionDays === 0 ? 'kept forever' : `deleted after ${cfg.eventsRetentionDays} days`
    }`,
  );

  const shutdown = (signal: string) => {
    console.log(`[open-think serve] ${signal} received, shutting down`);
    scheduler.stop();
    server.close();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

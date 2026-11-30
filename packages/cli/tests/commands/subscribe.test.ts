import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { serve, type ServerType } from '@hono/node-server';
import { createApp } from '../../src/serve/app.js';
import { buildDefaultRegistry } from '../../src/serve/connectors/registry.js';
import { openDb, type Database } from '../../src/serve/db.js';
import { createVault, type Vault } from '../../src/serve/vault/index.js';
import { createScheduler, type SchedulerHandle } from '../../src/serve/scheduler/index.js';
import { saveConfig, getConfig } from '../../src/lib/config.js';
import { createTestCortex, type TestCortex } from '../fixtures/cortex.js';
import { subscribeCommand } from '../../src/commands/subscribe.js';
import { getCortexDb } from '../../src/db/engrams.js';

// In-process proxy fixture: spin a real Hono app on a free port with a
// :memory: SQLite, run the subscribe commands against it, and assert the
// CLI side wires everything correctly. We do NOT mock the proxy — the
// surface is small enough that asserting against the real handler keeps
// the contract honest end-to-end.

interface ProxyFixture {
  url: string;
  token: string;
  db: Database;
  scheduler: SchedulerHandle;
  close: () => Promise<void>;
}

async function startProxy(): Promise<ProxyFixture> {
  const token = randomBytes(16).toString('hex');
  // bearerAuth reads THINK_TOKEN at middleware-creation time inside
  // createApp, so the env var has to be set BEFORE we wire up the app.
  process.env.THINK_TOKEN = token;

  const vaultKey = randomBytes(32);
  const vault: Vault = createVault(vaultKey);
  const db: Database = openDb(':memory:');
  const registry = buildDefaultRegistry();
  const app = createApp({ db, vault, registry });

  // Build a scheduler but don't `start()` — the timer would race with the
  // tests. Tests call `scheduler.tickOnce()` to drive event production
  // explicitly (the mock connector emits events on each tick).
  const scheduler = createScheduler({ db, registry, vault, intervalMs: 1_000_000 });

  const server: ServerType = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => {
    server.once('listening', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('proxy listen failed');
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    url,
    token,
    db,
    scheduler,
    close: () =>
      new Promise<void>((resolve) => {
        scheduler.stop();
        server.close(() => resolve());
        db.close();
      }),
  };
}

describe('think subscribe surface', () => {
  let proxy: ProxyFixture;
  let cortex: TestCortex | null = null;
  let originalThinkToken: string | undefined;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    originalThinkToken = process.env.THINK_TOKEN;
    proxy = await startProxy();
  });

  afterAll(async () => {
    await proxy.close();
    if (originalThinkToken === undefined) delete process.env.THINK_TOKEN;
    else process.env.THINK_TOKEN = originalThinkToken;
  });

  beforeEach(async () => {
    cortex = createTestCortex();
    // Set a real cortex active so the subscribe commands resolve one.
    saveConfig({
      ...getConfig(),
      cortex: { author: 'test', active: cortex.name },
      subscriptions: { proxyUrl: proxy.url, token: proxy.token },
    });
    // Reset proxy state between tests so subs added by one test don't bleed
    // into "no new events"/"--quiet stays silent" assertions in another.
    const cfg = { proxyUrl: proxy.url, token: proxy.token };
    const { listSubscriptions, deleteSubscription } = await import(
      '../../src/lib/proxy-client.js'
    );
    const existing = await listSubscriptions(cfg);
    for (const s of existing) await deleteSubscription(cfg, s.id);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
  });

  afterEach(() => {
    cortex?.cleanup();
    cortex = null;
    vi.restoreAllMocks();
  });

  // commander 13's `parseAsync` throws if `process.exit` is mocked (the
  // help flow exits 0). Wrap in a helper that swallows the synthetic exit.
  async function run(args: string[]): Promise<void> {
    // Each subcommand parse re-uses the same Command instance; reset its
    // arg state between invocations (commander mutates internal state).
    await subscribeCommand.parseAsync(['node', 'subscribe', ...args]);
  }

  it('configure --proxy --token writes to config', async () => {
    await run(['configure', '--proxy', proxy.url, '--token', 'fresh-token']);
    const cfg = getConfig();
    expect(cfg.subscriptions?.proxyUrl).toBe(proxy.url);
    expect(cfg.subscriptions?.token).toBe('fresh-token');
  });

  it('configure rejects non-http URLs', async () => {
    await expect(run(['configure', '--proxy', 'ftp://x', '--token', 't'])).rejects.toThrow(/process\.exit\(1\)/);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('add → list → remove round-trips through the proxy', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });

    await run(['add', 'mock', '3', '--accept-data-flow']);
    // Captured `id:` line is the second print after the ✓ banner; pull it out.
    const idLine = logs.find((l) => l.includes('id:'));
    expect(idLine).toBeDefined();
    const subId = idLine!.split('id:')[1]!.trim().replace(/\x1b\[\d+m/g, '');
    expect(subId.length).toBeGreaterThan(0);

    logs.length = 0;
    await run(['list']);
    expect(logs.some((l) => l.includes(subId))).toBe(true);
    expect(logs.some((l) => l.includes('mock'))).toBe(true);

    logs.length = 0;
    await run(['remove', subId]);
    expect(logs.some((l) => l.includes('Removed subscription'))).toBe(true);

    logs.length = 0;
    await run(['list']);
    // After removal the table prints the empty-state line.
    expect(logs.some((l) => l.toLowerCase().includes('no subscriptions'))).toBe(true);
  });

  it('poll (default) prints the deprecation pointer and writes nothing', async () => {
    if (!cortex) throw new Error('cortex fixture missing');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });

    await run(['add', 'mock', '2', '--accept-data-flow']);
    const idLine = logs.find((l) => l.includes('id:'))!;
    const subId = idLine.split('id:')[1]!.trim().replace(/\x1b\[\d+m/g, '');
    await proxy.scheduler.tickOnce();

    logs.length = 0;
    await run(['poll']);

    // Deprecation warning + suggest `think pull <team-cortex>` as the replacement.
    expect(logs.some((l) => /deprecated/i.test(l))).toBe(true);
    expect(logs.some((l) => /think pull/.test(l))).toBe(true);

    // AGT-1303: the local write path is gone, so nothing lands anywhere
    // despite events being available on the proxy.
    const db = getCortexDb(cortex.name);
    const row = db.prepare(`SELECT count(*) AS c FROM engrams WHERE episode_key = ?`).get('subscribe:mock') as { c: number };
    expect(row.c).toBe(0);

    // Cursor stays unmoved — the deprecated path is a no-op.
    const cursor = getConfig().subscriptions?.cursors?.[subId];
    expect(cursor ?? 0).toBe(0);
  });

  it('poll --quiet stays silent (deprecated path is a no-op under --quiet)', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    // Default (deprecated) path under --quiet must stay silent so the
    // LaunchAgent doesn't spam users post-migration.
    await run(['poll', '--quiet']);
    expect(logs).toEqual([]);
  });

  it('poll --legacy-engrams is rejected with a removal note and a non-zero exit', async () => {
    // AGT-1303: the flag stays registered-but-hidden purely so it gets OUR
    // one-line note rather than commander's generic "unknown option".
    const errs: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(((chunk: unknown) => {
        errs.push(String(chunk));
        return true;
      }) as never);
    const prevExitCode = process.exitCode;

    await run(['poll', '--legacy-engrams']);

    expect(process.exitCode).toBe(1);
    expect(errs.join('')).toMatch(/--legacy-engrams has been removed/);
    expect(errs.join('')).toMatch(/think pull/);

    process.exitCode = prevExitCode;
    stderrSpy.mockRestore();
  });

  it('poll --legacy-engrams still fails under --quiet', async () => {
    const errs: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(((chunk: unknown) => {
        errs.push(String(chunk));
        return true;
      }) as never);
    const prevExitCode = process.exitCode;

    await run(['poll', '--legacy-engrams', '--quiet']);

    expect(process.exitCode).toBe(1);
    expect(errs.join('')).toMatch(/--legacy-engrams has been removed/);

    process.exitCode = prevExitCode;
    stderrSpy.mockRestore();
  });

  it('show prints proxy URL with token redacted', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    await run(['show']);
    expect(logs.some((l) => l.includes(proxy.url))).toBe(true);
    expect(logs.some((l) => l.includes('redacted'))).toBe(true);
    expect(logs.every((l) => !l.includes(proxy.token))).toBe(true);
  });

  it('redact-set stores selectors on the proxy and clears them with zero paths (AGT-2337)', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    await run(['add', 'mock', '1', '--accept-data-flow']);
    const idLine = logs.find((l) => l.includes('id:'))!;
    const subId = idLine.split('id:')[1]!.trim().replace(/\x1b\[\d+m/g, '');
    const stored = () =>
      (proxy.db.prepare('SELECT redact_selectors FROM subscriptions WHERE id = ?').get(subId) as {
        redact_selectors: string | null;
      }).redact_selectors;

    await run(['redact-set', subId, '$.user.email', 'headers.x-real-ip']);
    expect(JSON.parse(stored()!)).toEqual(['$.user.email', 'headers.x-real-ip']);
    expect(getConfig().subscriptions?.redact?.[subId]).toEqual(['$.user.email', 'headers.x-real-ip']);

    await run(['redact-set', subId]);
    expect(stored()).toBeNull();
    expect(getConfig().subscriptions?.redact?.[subId]).toBeUndefined();
  });

  it('redact-set fails non-zero for an unknown subscription and writes no local copy', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(run(['redact-set', 'no-such-sub', '$.user.email'])).rejects.toThrow(/process\.exit\(1\)/);
    expect(getConfig().subscriptions?.redact?.['no-such-sub']).toBeUndefined();
  });

  // think-cli#119: event-kind filter + brief curation, on add and on set.
  function settingsRow(subId: string) {
    return proxy.db
      .prepare('SELECT event_kinds, curation, curation_max_words FROM subscriptions WHERE id = ?')
      .get(subId) as { event_kinds: string | null; curation: string | null; curation_max_words: number | null };
  }

  async function addAndGetId(args: string[]): Promise<{ subId: string; logs: string[] }> {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    await run(['add', ...args, '--accept-data-flow']);
    const idLine = logs.find((l) => l.includes('id:'))!;
    return { subId: idLine.split('id:')[1]!.trim().replace(/\x1b\[\d+m/g, ''), logs };
  }

  it('add --event-kinds --curation --max-words stores the settings on the proxy (#119)', async () => {
    const { subId, logs } = await addAndGetId([
      'github', 'octo/widget', '--event-kinds', 'pull_request.merged,release.published', '--curation', 'brief', '--max-words', '25',
    ]);
    expect(settingsRow(subId)).toEqual({
      event_kinds: '["pull_request.merged","release.published"]',
      curation: 'brief',
      curation_max_words: 25,
    });
    expect(logs.some((l) => l.includes('pull_request.merged, release.published'))).toBe(true);

    logs.length = 0;
    await run(['list']);
    expect(
      logs.some((l) => l.includes('kinds=pull_request.merged,release.published curation=brief max-words=25')),
    ).toBe(true);
  });

  it('add with no settings flags leaves every setting unset (#119)', async () => {
    const { subId } = await addAndGetId(['github', 'octo/plain']);
    expect(settingsRow(subId)).toEqual({ event_kinds: null, curation: null, curation_max_words: null });
  });

  it('add rejects an unknown kind before contacting the proxy, listing the valid kinds (#119)', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      errors.push(String(line));
    });
    await expect(
      run(['add', 'github', 'octo/widget', '--event-kinds', 'pull_request.merged,pr.opened', '--accept-data-flow']),
    ).rejects.toThrow(/process\.exit\(1\)/);
    const message = errors.join('\n');
    expect(message).toContain('unknown GitHub event kind: pr.opened');
    expect(message).toContain('pull_request.merged, pull_request.closed_unmerged, issue.closed, release.published');
    expect(proxy.db.prepare('SELECT COUNT(*) AS n FROM subscriptions').get()).toEqual({ n: 0 });
  });

  it('add rejects --event-kinds on a non-github subscription (#119)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      run(['add', 'mock', '1', '--event-kinds', 'issue.closed', '--accept-data-flow']),
    ).rejects.toThrow(/process\.exit\(1\)/);
    expect(proxy.db.prepare('SELECT COUNT(*) AS n FROM subscriptions').get()).toEqual({ n: 0 });
  });

  it('set changes an existing subscription in place and keeps its credential (#119)', async () => {
    const { subId } = await addAndGetId(['github', 'octo/widget']);
    const { setCredential } = await import('../../src/lib/proxy-client.js');
    await setCredential({ proxyUrl: proxy.url, token: proxy.token }, subId, 'ghp_keep_me');
    const credentialRows = () =>
      proxy.db.prepare('SELECT COUNT(*) AS n FROM source_credentials WHERE subscription_id = ?').get(subId);
    expect(credentialRows()).toEqual({ n: 1 });

    await run(['set', subId, '--event-kinds', 'pull_request.merged', '--curation', 'brief', '--max-words', '30']);
    expect(settingsRow(subId)).toEqual({
      event_kinds: '["pull_request.merged"]',
      curation: 'brief',
      curation_max_words: 30,
    });
    expect(credentialRows()).toEqual({ n: 1 });

    // `default` clears one setting and leaves the others alone.
    await run(['set', subId, '--event-kinds', 'default']);
    expect(settingsRow(subId)).toEqual({ event_kinds: null, curation: 'brief', curation_max_words: 30 });
    await run(['set', subId, '--curation', 'default', '--max-words', 'default']);
    expect(settingsRow(subId)).toEqual({ event_kinds: null, curation: null, curation_max_words: null });
    expect(credentialRows()).toEqual({ n: 1 });
  });

  it('set fails non-zero with nothing to change, a bad value, or an unknown subscription (#119)', async () => {
    const { subId } = await addAndGetId(['github', 'octo/widget']);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      errors.push(String(line));
    });
    await expect(run(['set', subId])).rejects.toThrow(/process\.exit\(1\)/);
    expect(errors.join('\n')).toContain('nothing to change');
    await expect(run(['set', subId, '--curation', 'tiny'])).rejects.toThrow(/process\.exit\(1\)/);
    await expect(run(['set', subId, '--max-words', '2'])).rejects.toThrow(/process\.exit\(1\)/);
    await expect(run(['set', 'no-such-sub', '--curation', 'brief'])).rejects.toThrow(/process\.exit\(1\)/);
    expect(errors.join('\n')).toContain('subscription not found');
    expect(settingsRow(subId)).toEqual({ event_kinds: null, curation: null, curation_max_words: null });
  });
});

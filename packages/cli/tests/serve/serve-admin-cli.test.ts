import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { serveCommand } from '../../src/commands/serve.js';
import { openDb } from '../../src/serve/db.js';
import { createVault } from '../../src/serve/vault/index.js';
import { addSubscription } from '../../src/serve/admin.js';
import { loadVaultKey } from '../../src/serve/vault/key.js';

/**
 * End-to-end CLI tests for `think serve subscribe`, `unsubscribe`,
 * `creds add`, and the AGT-388 enhancements to `status`. Drives the
 * actual commander wiring via `parseAsync` and inspects sqlite state
 * afterwards.
 */

function findSub(name: string) {
  const sub = serveCommand.commands.find((c) => c.name() === name);
  if (!sub) throw new Error(`expected \`serve ${name}\` subcommand to be registered`);
  return sub;
}

function findCredsSub(name: string) {
  const creds = findSub('creds');
  const sub = creds.commands.find((c) => c.name() === name);
  if (!sub) throw new Error(`expected \`serve creds ${name}\` subcommand to be registered`);
  return sub;
}

let tmpDir: string;
let prevDbPath: string | undefined;
let prevVaultKey: string | undefined;
let prevGithubPat: string | undefined;
let prevCredPlaintext: string | undefined;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
let prevExitCode: number | string | undefined;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'serve-admin-cli-'));
  prevDbPath = process.env.THINK_DB_PATH;
  prevVaultKey = process.env.THINK_VAULT_KEY;
  prevGithubPat = process.env.THINK_GITHUB_PAT;
  prevCredPlaintext = process.env.THINK_CRED_PLAINTEXT;
  process.env.THINK_DB_PATH = join(tmpDir, 'proxy.sqlite');
  // Pin a deterministic vault key so the CLI loads the same bytes the
  // test fixture would use. Base64 of 32 random bytes.
  process.env.THINK_VAULT_KEY = randomBytes(32).toString('base64');
  delete process.env.THINK_GITHUB_PAT;
  delete process.env.THINK_CRED_PLAINTEXT;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  prevExitCode = process.exitCode;
  process.exitCode = undefined;
});

afterEach(() => {
  logSpy.mockRestore();
  errorSpy.mockRestore();
  process.exitCode = prevExitCode;
  if (prevDbPath === undefined) delete process.env.THINK_DB_PATH;
  else process.env.THINK_DB_PATH = prevDbPath;
  if (prevVaultKey === undefined) delete process.env.THINK_VAULT_KEY;
  else process.env.THINK_VAULT_KEY = prevVaultKey;
  if (prevGithubPat === undefined) delete process.env.THINK_GITHUB_PAT;
  else process.env.THINK_GITHUB_PAT = prevGithubPat;
  if (prevCredPlaintext === undefined) delete process.env.THINK_CRED_PLAINTEXT;
  else process.env.THINK_CRED_PLAINTEXT = prevCredPlaintext;
  rmSync(tmpDir, { recursive: true, force: true });
});

function getOutput(): string {
  return logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
}

function getErrors(): string {
  return errorSpy.mock.calls.map((c) => c.join(' ')).join('\n');
}

describe('think serve subscribe (AGT-388 AC #2)', () => {
  it('inserts a row, prints the id, and is picked up by sqlite', async () => {
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/widget']);
    expect(getOutput()).toMatch(/subscribed: kind=github pattern=octo\/widget/);

    const db = openDb(process.env.THINK_DB_PATH as string);
    const row = db
      .prepare('SELECT id, kind, pattern FROM subscriptions WHERE kind = ? AND pattern = ?')
      .get('github', 'octo/widget') as { id: string; kind: string; pattern: string } | undefined;
    expect(row).toBeDefined();
    expect(row!.kind).toBe('github');
    expect(row!.pattern).toBe('octo/widget');
    db.close();
  });

  it('is idempotent: second invocation reports already-subscribed without duplicating', async () => {
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/widget']);
    logSpy.mockClear();
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/widget']);
    expect(getOutput()).toMatch(/already subscribed/);

    const db = openDb(process.env.THINK_DB_PATH as string);
    const count = db
      .prepare('SELECT COUNT(*) AS n FROM subscriptions WHERE kind = ? AND pattern = ?')
      .get('github', 'octo/widget') as { n: number };
    expect(count.n).toBe(1);
    db.close();
  });

  it('hints at `creds add` only for kinds that need a credential (mock gets no hint)', async () => {
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/widget']);
    expect(getOutput()).toMatch(/creds add github octo\/widget/);

    logSpy.mockClear();
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'linear', 'ENG']);
    expect(getOutput()).toMatch(/creds add linear ENG/);
    expect(getOutput()).toMatch(/THINK_LINEAR_PAT/);

    logSpy.mockClear();
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'slack', 'acme']);
    expect(getOutput()).toMatch(/creds add slack acme/);
    expect(getOutput()).toMatch(/THINK_SLACK_PAT/);
    expect(getOutput()).toMatch(/THINK_SLACK_CLOSING_REACTION/);

    logSpy.mockClear();
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'mock', 'whatever']);
    expect(getOutput()).not.toMatch(/creds add/);
  });
});

describe('think serve unsubscribe (AGT-388 AC #3)', () => {
  it('removes the matching row and reports the id', async () => {
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/widget']);
    logSpy.mockClear();
    await findSub('unsubscribe').parseAsync(['node', 'unsubscribe', 'github', 'octo/widget']);
    expect(getOutput()).toMatch(/unsubscribed: kind=github pattern=octo\/widget/);

    const db = openDb(process.env.THINK_DB_PATH as string);
    const row = db
      .prepare('SELECT id FROM subscriptions WHERE kind = ? AND pattern = ?')
      .get('github', 'octo/widget');
    expect(row).toBeUndefined();
    db.close();
  });

  it('exits non-zero and logs to stderr when no match', async () => {
    await findSub('unsubscribe').parseAsync(['node', 'unsubscribe', 'github', 'octo/widget']);
    expect(getErrors()).toMatch(/no subscription found/);
    expect(process.exitCode).toBe(1);
  });
});

describe('think serve creds add (AGT-388 AC #1)', () => {
  it('stores the credential from $THINK_GITHUB_PAT', async () => {
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/widget']);
    logSpy.mockClear();

    process.env.THINK_GITHUB_PAT = 'ghp_via_env';
    await findCredsSub('add').parseAsync(['node', 'add', 'github', 'octo/widget']);
    expect(getOutput()).toMatch(/credential stored for kind=github pattern=octo\/widget/);

    // Load via the vault to confirm round-trip.
    const db = openDb(process.env.THINK_DB_PATH as string);
    const vault = createVault(loadVaultKey({ env: process.env }));
    const row = db
      .prepare('SELECT id FROM subscriptions WHERE kind = ? AND pattern = ?')
      .get('github', 'octo/widget') as { id: string };
    expect(vault.load(db, row.id)).toBe('ghp_via_env');
    db.close();
  });

  it('falls back to $THINK_CRED_PLAINTEXT for non-github kinds', async () => {
    // Register an arbitrary `acme` subscription and store a credential via
    // the generic env var. Demonstrates the env-name-by-kind hint is just
    // a default and stdin/THINK_CRED_PLAINTEXT remain as fallbacks.
    const db = openDb(process.env.THINK_DB_PATH as string);
    addSubscription(db, 'acme', 'team-a');
    db.close();

    process.env.THINK_CRED_PLAINTEXT = 'acme-secret-zz';
    await findCredsSub('add').parseAsync(['node', 'add', 'acme', 'team-a']);
    expect(getOutput()).toMatch(/credential stored for kind=acme/);

    const db2 = openDb(process.env.THINK_DB_PATH as string);
    const vault = createVault(loadVaultKey({ env: process.env }));
    const row = db2
      .prepare('SELECT id FROM subscriptions WHERE kind = ? AND pattern = ?')
      .get('acme', 'team-a') as { id: string };
    expect(vault.load(db2, row.id)).toBe('acme-secret-zz');
    db2.close();
  });

  it('errors when no subscription matches', async () => {
    process.env.THINK_GITHUB_PAT = 'ghp_xxx';
    await findCredsSub('add').parseAsync(['node', 'add', 'github', 'no-such/repo']);
    expect(getErrors()).toMatch(/no subscription found/);
    expect(process.exitCode).toBe(1);
  });

  it('errors when no credential is provided (no env, no stdin)', async () => {
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/widget']);
    logSpy.mockClear();

    // Force isTTY=true to make stdin-read short-circuit (no piped input).
    const origIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    try {
      await findCredsSub('add').parseAsync(['node', 'add', 'github', 'octo/widget']);
      expect(getErrors()).toMatch(/no credential provided/);
      expect(process.exitCode).toBe(1);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', {
        value: origIsTTY,
        configurable: true,
      });
    }
  });
});

describe('think serve status (AGT-388 AC #4)', () => {
  it('lists subscriptions grouped by kind', async () => {
    const db = openDb(process.env.THINK_DB_PATH as string);
    addSubscription(db, 'github', 'octo/widget');
    addSubscription(db, 'github', 'octo/sprocket');
    addSubscription(db, 'mock', '3');
    db.close();

    await findSub('status').parseAsync(['node', 'status']);
    const out = getOutput();
    expect(out).toMatch(/subscriptions:/);
    expect(out).toMatch(/github:/);
    expect(out).toMatch(/octo\/widget/);
    expect(out).toMatch(/octo\/sprocket/);
    expect(out).toMatch(/mock:/);
  });

  it('signals empty state explicitly', async () => {
    // Touch the DB so the schema exists but no subscriptions are added.
    openDb(process.env.THINK_DB_PATH as string).close();
    await findSub('status').parseAsync(['node', 'status']);
    const out = getOutput();
    expect(out).toMatch(/subscriptions:/);
    expect(out).toMatch(/\(none\)/);
  });
});

// think-cli#119 — host-side event-kind filter + brief curation.
describe('think serve subscribe / set: ingest settings (#119)', () => {
  function settingsRow(pattern: string) {
    const db = openDb(process.env.THINK_DB_PATH as string);
    try {
      return db
        .prepare('SELECT event_kinds, curation, curation_max_words FROM subscriptions WHERE kind = ? AND pattern = ?')
        .get('github', pattern) as
        | { event_kinds: string | null; curation: string | null; curation_max_words: number | null }
        | undefined;
    } finally {
      db.close();
    }
  }

  it('subscribe with no flags leaves every setting unset', async () => {
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/plain']);
    expect(settingsRow('octo/plain')).toEqual({ event_kinds: null, curation: null, curation_max_words: null });
    expect(getOutput()).not.toMatch(/settings:/);
  });

  it('subscribe --event-kinds --curation --max-words stores the settings on a new subscription', async () => {
    await findSub('subscribe').parseAsync([
      'node', 'subscribe', 'github', 'octo/widget',
      '--event-kinds', 'pull_request.merged,release.published', '--curation', 'brief', '--max-words', '25',
    ]);
    expect(settingsRow('octo/widget')).toEqual({
      event_kinds: '["pull_request.merged","release.published"]',
      curation: 'brief',
      curation_max_words: 25,
    });
    expect(getOutput()).toMatch(/settings: kinds=pull_request\.merged,release\.published curation=brief max-words=25/);
    expect(process.exitCode).toBeUndefined();
  });

  it('subscribe rejects an unknown kind, lists the valid ones, and creates nothing', async () => {
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/widget', '--event-kinds', 'pr.merged']);
    expect(process.exitCode).toBe(1);
    expect(getErrors()).toMatch(/unknown GitHub event kind: pr\.merged/);
    expect(getErrors()).toMatch(/valid kinds: pull_request\.merged, pull_request\.closed_unmerged, issue\.closed, release\.published/);
    expect(settingsRow('octo/widget')).toBeUndefined();
  });

  it('subscribe with flags on an existing subscription changes nothing and exits non-zero', async () => {
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/widget']);
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/widget', '--curation', 'brief']);
    expect(process.exitCode).toBe(1);
    expect(getErrors()).toMatch(/settings were NOT changed/);
    expect(getErrors()).toMatch(/think serve set github octo\/widget/);
    expect(settingsRow('octo/widget')).toEqual({ event_kinds: null, curation: null, curation_max_words: null });
  });

  it('set changes a live subscription and keeps its credential and poll position', async () => {
    const db = openDb(process.env.THINK_DB_PATH as string);
    const { subscription } = addSubscription(db, 'github', 'octo/widget');
    const vault = createVault(loadVaultKey());
    vault.store(db, subscription.id, 'ghp_keep_me');
    db.prepare('UPDATE subscriptions SET cursor = ?, redact_selectors = ? WHERE id = ?').run(
      '{"issuesSince":"2026-05-19T12:00:00.001Z"}',
      '["$.user.email"]',
      subscription.id,
    );
    db.close();

    await findSub('set').parseAsync([
      'node', 'set', 'github', 'octo/widget', '--event-kinds', 'pull_request.merged', '--curation', 'brief', '--max-words', '30',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(getOutput()).toMatch(/updated: kind=github pattern=octo\/widget/);
    expect(getOutput()).toMatch(/settings: kinds=pull_request\.merged curation=brief max-words=30/);
    expect(settingsRow('octo/widget')).toEqual({
      event_kinds: '["pull_request.merged"]',
      curation: 'brief',
      curation_max_words: 30,
    });

    const after = openDb(process.env.THINK_DB_PATH as string);
    expect(createVault(loadVaultKey()).load(after, subscription.id)).toBe('ghp_keep_me');
    expect(after.prepare('SELECT cursor, redact_selectors FROM subscriptions WHERE id = ?').get(subscription.id)).toEqual({
      cursor: '{"issuesSince":"2026-05-19T12:00:00.001Z"}',
      redact_selectors: '["$.user.email"]',
    });
    after.close();

    // `default` clears one setting and leaves the rest.
    await findSub('set').parseAsync(['node', 'set', 'github', 'octo/widget', '--event-kinds', 'default']);
    expect(settingsRow('octo/widget')).toEqual({ event_kinds: null, curation: 'brief', curation_max_words: 30 });
  });

  it('set exits non-zero for nothing to change, bad values, and an unknown subscription', async () => {
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'github', 'octo/widget']);
    const attempts: string[][] = [
      [],
      ['--event-kinds', 'nope'],
      ['--curation', 'tiny'],
      ['--max-words', '2'],
      ['--max-words', 'many'],
    ];
    for (const flags of attempts) {
      process.exitCode = undefined;
      await findSub('set').parseAsync(['node', 'set', 'github', 'octo/widget', ...flags]);
      expect(process.exitCode, flags.join(' ')).toBe(1);
    }
    expect(settingsRow('octo/widget')).toEqual({ event_kinds: null, curation: null, curation_max_words: null });

    process.exitCode = undefined;
    await findSub('set').parseAsync(['node', 'set', 'github', 'octo/missing', '--curation', 'brief']);
    expect(process.exitCode).toBe(1);
    expect(getErrors()).toMatch(/no subscription found for kind=github pattern=octo\/missing/);
  });

  it('set rejects event kinds on a non-github subscription but allows brief curation there', async () => {
    await findSub('subscribe').parseAsync(['node', 'subscribe', 'linear', 'ENG']);
    await findSub('set').parseAsync(['node', 'set', 'linear', 'ENG', '--event-kinds', 'issue.closed']);
    expect(process.exitCode).toBe(1);
    expect(getErrors()).toMatch(/only be set on a github subscription/);

    process.exitCode = undefined;
    await findSub('set').parseAsync(['node', 'set', 'linear', 'ENG', '--curation', 'brief']);
    expect(process.exitCode).toBeUndefined();
  });

  it('status shows a subscription\'s settings, and nothing extra when none are set', async () => {
    const db = openDb(process.env.THINK_DB_PATH as string);
    addSubscription(db, 'github', 'octo/plain');
    addSubscription(db, 'github', 'octo/widget', {
      settings: { event_kinds: ['pull_request.merged'], curation: 'brief', max_words: 20 },
    });
    db.close();

    await findSub('status').parseAsync(['node', 'status']);
    const out = getOutput();
    expect(out).toMatch(/kinds=pull_request\.merged curation=brief max-words=20/);
    expect(out.match(/kinds=/g)).toHaveLength(1);
  });
});

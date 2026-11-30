/**
 * think-cli#119 — per-subscription ingest settings for `think serve`:
 * a GitHub event-kind filter and a brief curation mode, both changeable on a
 * live subscription without removing it.
 */
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestClient, type TestClient } from './fixtures/app-client.js';
import { createGitHubConnector, type FetchFn } from '../../src/serve/connectors/github.js';
import { buildDefaultRegistry, registerConnector } from '../../src/serve/connectors/registry.js';
import type { PollContext, SourceConnector } from '../../src/serve/connectors/types.js';
import { ensureSchema } from '../../src/serve/db/schema.js';
import { processTerminalEvent, selectUncuratedEvents } from '../../src/serve/event-curator.js';
import type { runTerminalEventCuration } from '../../src/lib/curator.js';
import {
  GITHUB_EVENT_KINDS,
  SubscriptionSettingError,
  clampToSingleLine,
  decodeStoredEventKinds,
  normalizeGitHubEventKinds,
  parseBriefMaxWords,
  parseCurationMode,
  parseGitHubEventKindsList,
  readGitHubEnvDefaults,
  resolveCuration,
  resolveGitHubEventKinds,
} from '../../src/lib/subscription-settings.js';
import { _resetGlossaryCachesForTests } from '../../src/lib/curation-glossary.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ENV_NAMES = [
  'THINK_GITHUB_EVENT_KINDS',
  'THINK_GITHUB_CURATION',
  'THINK_GITHUB_CURATION_MAX_WORDS',
  'THINK_CURATION_GLOSSARY',
] as const;

let savedEnv: Record<string, string | undefined>;
beforeEach(() => {
  savedEnv = {};
  for (const name of ENV_NAMES) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
});
afterEach(() => {
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

// ---------------------------------------------------------------------------
// lib/subscription-settings
// ---------------------------------------------------------------------------

describe('subscription-settings: validation', () => {
  it('accepts known kinds, trimming and de-duplicating', () => {
    expect(parseGitHubEventKindsList(' pull_request.merged , release.published,pull_request.merged')).toEqual([
      'pull_request.merged',
      'release.published',
    ]);
  });

  it('rejects an unknown kind, naming it and listing the valid kinds', () => {
    let message = '';
    try {
      normalizeGitHubEventKinds(['pull_request.merged', 'pr.merged']);
    } catch (err) {
      expect(err).toBeInstanceOf(SubscriptionSettingError);
      message = (err as Error).message;
    }
    expect(message).toContain('unknown GitHub event kind: pr.merged');
    for (const kind of GITHUB_EVENT_KINDS) expect(message).toContain(kind);
  });

  it('rejects an empty list', () => {
    expect(() => parseGitHubEventKindsList(' , ')).toThrow(/no event kinds given/);
  });

  it('parses curation modes and word caps, rejecting anything else', () => {
    expect(parseCurationMode('Brief')).toBe('brief');
    expect(parseCurationMode('full')).toBe('full');
    expect(() => parseCurationMode('short')).toThrow(/valid modes: full, brief/);
    expect(parseBriefMaxWords('30')).toBe(30);
    expect(() => parseBriefMaxWords('4')).toThrow(/integer from 5 to 200/);
    expect(() => parseBriefMaxWords('201')).toThrow(/integer from 5 to 200/);
    expect(() => parseBriefMaxWords('12.5')).toThrow(/integer from 5 to 200/);
    expect(() => parseBriefMaxWords('many')).toThrow(/integer from 5 to 200/);
  });

  it('reads the env defaults, and an invalid value throws naming the variable', () => {
    expect(readGitHubEnvDefaults({})).toEqual({ eventKinds: undefined, curation: undefined, maxWords: undefined });
    expect(
      readGitHubEnvDefaults({
        THINK_GITHUB_EVENT_KINDS: 'pull_request.merged,release.published',
        THINK_GITHUB_CURATION: 'brief',
        THINK_GITHUB_CURATION_MAX_WORDS: '25',
      }),
    ).toEqual({ eventKinds: ['pull_request.merged', 'release.published'], curation: 'brief', maxWords: 25 });
    // Empty is the same as unset.
    expect(readGitHubEnvDefaults({ THINK_GITHUB_EVENT_KINDS: '  ' }).eventKinds).toBeUndefined();

    expect(() => readGitHubEnvDefaults({ THINK_GITHUB_EVENT_KINDS: 'pull_request.merged,nope' })).toThrow(
      /^THINK_GITHUB_EVENT_KINDS: unknown GitHub event kind: nope \(valid kinds: /,
    );
    expect(() => readGitHubEnvDefaults({ THINK_GITHUB_CURATION: 'tiny' })).toThrow(/^THINK_GITHUB_CURATION: /);
    expect(() => readGitHubEnvDefaults({ THINK_GITHUB_CURATION_MAX_WORDS: '0' })).toThrow(
      /^THINK_GITHUB_CURATION_MAX_WORDS: /,
    );
  });

  it('an invalid THINK_GITHUB_EVENT_KINDS stops the connector registry from building', () => {
    process.env.THINK_GITHUB_EVENT_KINDS = 'pull_request.merged,typo';
    expect(() => buildDefaultRegistry()).toThrow(/THINK_GITHUB_EVENT_KINDS: unknown GitHub event kind: typo/);
  });
});

describe('subscription-settings: precedence', () => {
  it('event kinds: subscription, then env, then all', () => {
    expect([...resolveGitHubEventKinds(['issue.closed'], ['release.published'])]).toEqual(['issue.closed']);
    expect([...resolveGitHubEventKinds(null, ['release.published'])]).toEqual(['release.published']);
    expect([...resolveGitHubEventKinds(null, undefined)]).toEqual([...GITHUB_EVENT_KINDS]);
    expect([...resolveGitHubEventKinds([], undefined)]).toEqual([...GITHUB_EVENT_KINDS]);
  });

  it('curation: subscription, then env (github only), then full / 30 words', () => {
    const env = { curation: 'brief' as const, maxWords: 20 };
    expect(resolveCuration('github', null, undefined)).toEqual({ mode: 'full', maxWords: 30 });
    expect(resolveCuration('github', { curation: null, curation_max_words: null }, env)).toEqual({
      mode: 'brief',
      maxWords: 20,
    });
    // An explicit `full` on the subscription beats a brief env default.
    expect(resolveCuration('github', { curation: 'full', curation_max_words: 40 }, env)).toEqual({
      mode: 'full',
      maxWords: 40,
    });
    // THINK_GITHUB_* does not reach other connectors.
    expect(resolveCuration('linear', { curation: null, curation_max_words: null }, env)).toEqual({
      mode: 'full',
      maxWords: 30,
    });
    expect(resolveCuration('linear', { curation: 'brief', curation_max_words: null }, env)).toEqual({
      mode: 'brief',
      maxWords: 30,
    });
    // Garbage in the columns falls back rather than being trusted.
    expect(resolveCuration('github', { curation: 'tiny', curation_max_words: 9999 }, undefined)).toEqual({
      mode: 'full',
      maxWords: 30,
    });
  });

  it('a corrupt stored kinds value reads as "not set", never as "filter everything"', () => {
    expect(decodeStoredEventKinds(null)).toBeNull();
    expect(decodeStoredEventKinds('not json')).toBeNull();
    expect(decodeStoredEventKinds('{"a":1}')).toBeNull();
    expect(decodeStoredEventKinds('["nope"]')).toBeNull();
    expect(decodeStoredEventKinds('["issue.closed","nope"]')).toEqual(['issue.closed']);
  });

  it('clampToSingleLine cuts at the cap and marks the cut', () => {
    expect(clampToSingleLine('one two  three\nfour', 10)).toBe('one two three four');
    expect(clampToSingleLine('one two three four five six', 5)).toBe('one two three four five…');
  });
});

// ---------------------------------------------------------------------------
// GitHub connector: kind filter
// ---------------------------------------------------------------------------

const BASE = 'https://api.github.com';
const TOKEN = 'ghp_test_pat_xxx';

/**
 * A repo with one of each terminal artifact: merged PR #1, closed-unmerged
 * PR #2, closed issue #3, published release id 77. Every request is logged so
 * tests can assert which enrichment calls a filter saved.
 */
function repoFetch(log: string[]): FetchFn {
  const listItem = (number: number, isPr: boolean) => ({
    number,
    title: `item ${number}`,
    state: 'closed',
    state_reason: null,
    body: 'body',
    closed_at: `2026-05-19T12:0${number}:00Z`,
    updated_at: `2026-05-19T12:0${number}:00Z`,
    user: { login: 'alice' },
    ...(isPr ? { pull_request: { url: `${BASE}/repos/octo/widget/pulls/${number}` } } : {}),
    labels: [],
  });
  const pull = (number: number, merged: boolean) => ({
    ...listItem(number, true),
    merged,
    merged_at: merged ? `2026-05-19T12:0${number}:00Z` : null,
    merge_commit_sha: merged ? 'abc123' : null,
    requested_reviewers: [],
    base: { ref: 'main' },
    head: { ref: 'feature', sha: 'deadbeef' },
  });
  const routes: Array<[string, unknown]> = [
    ['/repos/octo/widget/issues/1/comments', []],
    ['/repos/octo/widget/issues/2/comments', []],
    ['/repos/octo/widget/issues/3/comments', []],
    ['/repos/octo/widget/pulls/1/reviews', []],
    ['/repos/octo/widget/pulls/2/reviews', []],
    ['/repos/octo/widget/pulls/1', pull(1, true)],
    ['/repos/octo/widget/pulls/2', pull(2, false)],
    ['/repos/octo/widget/issues', [listItem(1, true), listItem(2, true), listItem(3, false)]],
    [
      '/repos/octo/widget/releases',
      [
        {
          id: 77,
          tag_name: 'v1.0.0',
          name: 'v1.0.0',
          body: 'notes',
          draft: false,
          prerelease: false,
          created_at: '2026-05-19T10:00:00Z',
          published_at: '2026-05-19T10:00:00Z',
          author: { login: 'alice' },
        },
      ],
    ],
  ];
  return async (url) => {
    const u = typeof url === 'string' ? url : String(url);
    log.push(u);
    const route = routes.find(([path]) => u === BASE + path || u.startsWith(`${BASE}${path}?`));
    if (!route) throw new Error(`mock fetch: no route matched ${u}`);
    return new Response(JSON.stringify(route[1]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

function ctx(eventKinds?: string[] | null): PollContext<never> {
  return {
    subscription: { id: 'sub-gh', kind: 'github', pattern: 'octo/widget', eventKinds },
    credential: TOKEN,
    cursor: null,
  } as PollContext<never>;
}

const kindsOf = (events: Array<{ payload: unknown }>) =>
  events.map((e) => (JSON.parse(e.payload as string) as { kind: string }).kind).sort();

describe('GitHub connector: event-kind filter', () => {
  it('with no filter anywhere, emits every kind (today\'s behaviour)', async () => {
    const connector = createGitHubConnector({ fetchImpl: repoFetch([]) });
    const result = await connector.poll(ctx());
    expect(kindsOf(result.events)).toEqual([...GITHUB_EVENT_KINDS].sort());
  });

  it('a per-subscription list keeps only those kinds and skips the enrichment calls', async () => {
    const log: string[] = [];
    const connector = createGitHubConnector({ fetchImpl: repoFetch(log) });
    const result = await connector.poll(ctx(['pull_request.merged']));

    expect(kindsOf(result.events)).toEqual(['pull_request.merged']);
    const paths = log.map((u) => u.replace(BASE, '').split('?')[0]);
    // The unmerged PR costs its one detail call (merged-ness is only known
    // from it) and nothing more; the issue costs nothing.
    expect(paths).toContain('/repos/octo/widget/pulls/2');
    expect(paths).not.toContain('/repos/octo/widget/issues/2/comments');
    expect(paths).not.toContain('/repos/octo/widget/pulls/2/reviews');
    expect(paths).not.toContain('/repos/octo/widget/issues/3/comments');
    // The merged PR is still fully enriched.
    expect(paths).toContain('/repos/octo/widget/issues/1/comments');
    expect(paths).toContain('/repos/octo/widget/pulls/1/reviews');
  });

  it('a filter with no PR kind makes no per-PR call at all', async () => {
    const log: string[] = [];
    const connector = createGitHubConnector({ fetchImpl: repoFetch(log) });
    const result = await connector.poll(ctx(['release.published']));

    expect(kindsOf(result.events)).toEqual(['release.published']);
    expect(log.some((u) => u.includes('/pulls/'))).toBe(false);
    expect(log.some((u) => u.includes('/comments'))).toBe(false);
  });

  it('skipped items are skipped for good: the cursor passes them and release ids are remembered', async () => {
    const connector = createGitHubConnector({ fetchImpl: repoFetch([]) });
    const first = await connector.poll(ctx(['issue.closed']));
    expect(kindsOf(first.events)).toEqual(['issue.closed']);
    // Cursor moved past all three issues/PRs (drained: +1ms past the newest).
    expect(first.nextCursor.issuesSince).toBe('2026-05-19T12:03:00.001Z');
    expect(first.nextCursor.emittedReleaseIds).toEqual([77]);

    // Widening the filter afterwards does not emit the release as backlog.
    const second = await connector.poll({ ...ctx(null), cursor: first.nextCursor } as PollContext<never>);
    expect(second.events.filter((e) => e.id.includes(':release:'))).toEqual([]);
  });

  it('THINK_GITHUB_EVENT_KINDS is the default for a subscription with no list', async () => {
    process.env.THINK_GITHUB_EVENT_KINDS = 'pull_request.merged,release.published';
    const connector = createGitHubConnector({ fetchImpl: repoFetch([]) });
    const result = await connector.poll(ctx());
    expect(kindsOf(result.events)).toEqual(['pull_request.merged', 'release.published']);
  });

  it('precedence: a subscription\'s own list wins over THINK_GITHUB_EVENT_KINDS', async () => {
    process.env.THINK_GITHUB_EVENT_KINDS = 'pull_request.merged';
    const connector = createGitHubConnector({ fetchImpl: repoFetch([]) });
    const result = await connector.poll(ctx(['issue.closed', 'pull_request.closed_unmerged']));
    expect(kindsOf(result.events)).toEqual(['issue.closed', 'pull_request.closed_unmerged']);
  });

  it('an invalid THINK_GITHUB_EVENT_KINDS throws when the connector is built', () => {
    process.env.THINK_GITHUB_EVENT_KINDS = 'merged';
    expect(() => createGitHubConnector()).toThrow(/THINK_GITHUB_EVENT_KINDS: unknown GitHub event kind: merged/);
  });
});

// ---------------------------------------------------------------------------
// Routes: create with settings, PATCH to change them
// ---------------------------------------------------------------------------

interface SubBody {
  subscription: {
    id: string;
    kind: string;
    pattern: string;
    event_kinds: string[] | null;
    curation: string | null;
    max_words: number | null;
  };
}

describe('subscription settings routes', () => {
  let client: TestClient;
  beforeEach(() => {
    client = createTestClient();
  });

  async function create(body: Record<string, unknown>) {
    return client.request<SubBody & { error?: string }>({ method: 'POST', path: '/v1/subscriptions', body });
  }
  async function patch(id: string, body: unknown, token?: string | null) {
    return client.request<SubBody & { error?: string }>({
      method: 'PATCH',
      path: `/v1/subscriptions/${id}`,
      body,
      token,
    });
  }

  it('a subscription created without settings has none (existing behaviour)', async () => {
    const r = await create({ kind: 'github', pattern: 'org/repo' });
    expect(r.status).toBe(201);
    expect(r.body.subscription).toMatchObject({ event_kinds: null, curation: null, max_words: null });
    const row = client.db
      .prepare('SELECT event_kinds, curation, curation_max_words FROM subscriptions WHERE id = ?')
      .get(r.body.subscription.id);
    expect(row).toEqual({ event_kinds: null, curation: null, curation_max_words: null });
  });

  it('POST stores settings and GET returns them', async () => {
    const r = await create({
      kind: 'github',
      pattern: 'org/repo',
      event_kinds: ['pull_request.merged', 'pull_request.merged'],
      curation: 'brief',
      max_words: 25,
    });
    expect(r.status).toBe(201);
    expect(r.body.subscription).toMatchObject({
      event_kinds: ['pull_request.merged'],
      curation: 'brief',
      max_words: 25,
    });
    const got = await client.request<SubBody>({ path: `/v1/subscriptions/${r.body.subscription.id}` });
    expect(got.body.subscription).toMatchObject({ event_kinds: ['pull_request.merged'], curation: 'brief', max_words: 25 });
    const list = await client.request<{ subscriptions: SubBody['subscription'][] }>({ path: '/v1/subscriptions' });
    expect(list.body.subscriptions[0]).toMatchObject({ event_kinds: ['pull_request.merged'], curation: 'brief' });
  });

  it('POST rejects an unknown kind with the valid kinds listed, and creates nothing', async () => {
    const r = await create({ kind: 'github', pattern: 'org/repo', event_kinds: ['pull_request.merged', 'pr.opened'] });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('unknown GitHub event kind: pr.opened');
    for (const kind of GITHUB_EVENT_KINDS) expect(r.body.error).toContain(kind);
    expect(client.db.prepare('SELECT COUNT(*) AS n FROM subscriptions').get()).toEqual({ n: 0 });
  });

  it('POST rejects an empty kinds list, kinds on a non-github subscription, and bad curation values', async () => {
    expect((await create({ kind: 'github', pattern: 'org/repo', event_kinds: [] })).status).toBe(400);

    const linear = await create({ kind: 'linear', pattern: 'ENG', event_kinds: ['issue.closed'] });
    expect(linear.status).toBe(400);
    expect(linear.body.error).toContain('only be set on a github subscription');

    const mode = await create({ kind: 'github', pattern: 'org/repo', curation: 'tiny' });
    expect(mode.status).toBe(400);
    expect(mode.body.error).toContain('curation must be one of: full, brief');

    const words = await create({ kind: 'github', pattern: 'org/repo', max_words: 3 });
    expect(words.status).toBe(400);
    expect(words.body.error).toContain('max_words must be an integer from 5 to 200');
  });

  it('PATCH changes only the fields given, and null clears one', async () => {
    const id = (await create({ kind: 'github', pattern: 'org/repo' })).body.subscription.id;

    const a = await patch(id, { event_kinds: ['pull_request.merged', 'release.published'] });
    expect(a.status).toBe(200);
    expect(a.body.subscription).toMatchObject({
      event_kinds: ['pull_request.merged', 'release.published'],
      curation: null,
      max_words: null,
    });

    const b = await patch(id, { curation: 'brief', max_words: 20 });
    expect(b.body.subscription).toMatchObject({
      event_kinds: ['pull_request.merged', 'release.published'],
      curation: 'brief',
      max_words: 20,
    });

    const c = await patch(id, { event_kinds: null });
    expect(c.body.subscription).toMatchObject({ event_kinds: null, curation: 'brief', max_words: 20 });
    expect(
      client.db.prepare('SELECT event_kinds, curation, curation_max_words FROM subscriptions WHERE id = ?').get(id),
    ).toEqual({ event_kinds: null, curation: 'brief', curation_max_words: 20 });
  });

  it('PATCH keeps the stored credential, the poll cursor and the redact selectors', async () => {
    const id = (await create({ kind: 'github', pattern: 'org/repo' })).body.subscription.id;
    const cred = await client.request({
      method: 'PUT',
      path: `/v1/subscriptions/${id}/credential`,
      body: { credential: 'ghp_keep_me' },
    });
    expect(cred.status).toBe(204);
    await client.request({ method: 'PUT', path: `/v1/subscriptions/${id}/redact`, body: { selectors: ['$.user.email'] } });
    client.db
      .prepare('UPDATE subscriptions SET cursor = ?, last_polled_at = ? WHERE id = ?')
      .run('{"issuesSince":"2026-05-19T12:00:00.001Z"}', '2026-05-19T12:05:00.000Z', id);

    const r = await patch(id, { event_kinds: ['pull_request.merged'], curation: 'brief', max_words: 30 });
    expect(r.status).toBe(200);

    expect(client.vault.load(client.db, id)).toBe('ghp_keep_me');
    expect(
      client.db.prepare('SELECT cursor, last_polled_at, redact_selectors FROM subscriptions WHERE id = ?').get(id),
    ).toEqual({
      cursor: '{"issuesSince":"2026-05-19T12:00:00.001Z"}',
      last_polled_at: '2026-05-19T12:05:00.000Z',
      redact_selectors: '["$.user.email"]',
    });
  });

  it('PATCH validates at the server: unknown kind, non-github, unknown field, empty body, unknown id', async () => {
    const id = (await create({ kind: 'github', pattern: 'org/repo', curation: 'brief' })).body.subscription.id;

    const unknown = await patch(id, { event_kinds: ['nope'] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toContain('unknown GitHub event kind: nope');
    expect(unknown.body.error).toContain('valid kinds: pull_request.merged');

    const field = await patch(id, { pattern: 'other/repo' });
    expect(field.status).toBe(400);
    expect(field.body.error).toContain('accepted fields: event_kinds, curation, max_words');

    expect((await patch(id, {})).status).toBe(400);
    expect((await patch(id, { max_words: 1000 })).status).toBe(400);
    expect((await patch(id, { curation: 'short' })).status).toBe(400);

    const linearId = (await create({ kind: 'linear', pattern: 'ENG' })).body.subscription.id;
    const linear = await patch(linearId, { event_kinds: ['issue.closed'] });
    expect(linear.status).toBe(400);
    // Curation mode is not GitHub-specific.
    expect((await patch(linearId, { curation: 'brief' })).status).toBe(200);

    expect((await patch('does-not-exist', { curation: 'brief' })).status).toBe(404);

    // None of the rejected requests changed the row.
    const got = await client.request<SubBody>({ path: `/v1/subscriptions/${id}` });
    expect(got.body.subscription).toMatchObject({ event_kinds: null, curation: 'brief', max_words: null });
  });

  it('PATCH requires the bearer token like its sibling routes', async () => {
    const id = (await create({ kind: 'github', pattern: 'org/repo' })).body.subscription.id;
    expect((await patch(id, { curation: 'brief' }, null)).status).toBe(401);
    expect((await patch(id, { curation: 'brief' }, 'wrong-token')).status).toBe(401);
    const got = await client.request<SubBody>({ path: `/v1/subscriptions/${id}` });
    expect(got.body.subscription.curation).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Scheduler: the stored kinds reach the connector
// ---------------------------------------------------------------------------

describe('scheduler passes the subscription\'s event kinds to the connector', () => {
  it('null when unset, the stored list once set', async () => {
    const seen: Array<string[] | null | undefined> = [];
    const tap: SourceConnector<null> = {
      kind: 'github',
      async poll(c) {
        seen.push(c.subscription.eventKinds);
        return { events: [], nextCursor: null };
      },
    };
    const registry = buildDefaultRegistry();
    registerConnector(registry, tap as SourceConnector);
    const client = createTestClient({ registry });

    const created = await client.request<SubBody>({
      method: 'POST',
      path: '/v1/subscriptions',
      body: { kind: 'github', pattern: 'org/repo' },
    });
    await client.tickOnce();
    await client.request({
      method: 'PATCH',
      path: `/v1/subscriptions/${created.body.subscription.id}`,
      body: { event_kinds: ['pull_request.merged'] },
    });
    await client.tickOnce();

    expect(seen).toEqual([null, ['pull_request.merged']]);
  });
});

// ---------------------------------------------------------------------------
// Event curator: curation mode per subscription
// ---------------------------------------------------------------------------

type CurateParams = Parameters<typeof runTerminalEventCuration>[0];

/** What the GitHub connector emits for a merged PR, as the scheduler stores it. */
const PR_PAYLOAD = {
  kind: 'pull_request.merged',
  repo: 'org/repo',
  number: 536,
  title: 'Fix OAuth refresh race (AGT-123)',
  body: 'Serialises token writes.',
  author: 'alice',
  commenter_email: 'carol@example.com',
  comments: [{ author: 'carol', body: 'please add a lock', created_at: '2026-05-19T11:30:00Z' }],
  reviews: [{ author: 'bob', state: 'APPROVED', body: 'lgtm', submitted_at: '2026-05-19T11:45:00Z' }],
};
// The connector hands the scheduler a JSON *string*, which the scheduler
// JSON-encodes again into `payload_json`.
const STORED_PAYLOAD_JSON = JSON.stringify(JSON.stringify(PR_PAYLOAD));

async function curateOnce(
  subscription: Record<string, unknown>,
  patchBody?: Record<string, unknown>,
): Promise<CurateParams> {
  const client = createTestClient();
  const created = await client.request<SubBody>({ method: 'POST', path: '/v1/subscriptions', body: subscription });
  expect(created.status).toBe(201);
  const subId = created.body.subscription.id;
  if (patchBody) {
    const r = await client.request({ method: 'PATCH', path: `/v1/subscriptions/${subId}`, body: patchBody });
    expect(r.status).toBe(200);
  }
  client.db
    .prepare(
      'INSERT INTO events (id, subscription_id, payload_json, episode_key, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run('evt-1', subId, STORED_PAYLOAD_JSON, 'github:org/repo#536', new Date().toISOString());
  const [event] = selectUncuratedEvents(client.db, { subscriptionId: subId });
  let seen: CurateParams | undefined;
  await processTerminalEvent({
    db: client.db,
    event: event!,
    peerId: 'proxy-test',
    cortexName: 'team',
    curate: async (params) => {
      seen = params;
      return { memories: [] };
    },
    writeMemories: () => ({ ids: [] }),
  });
  expect(seen).toBeDefined();
  return seen!;
}

describe('event curator: curation glossary (think-cli#122)', () => {
  beforeEach(() => _resetGlossaryCachesForTests());
  afterEach(() => _resetGlossaryCachesForTests());

  it('passes THINK_CURATION_GLOSSARY entries to the curator in both modes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'think-glossary-serve-'));
    try {
      const file = path.join(dir, 'glossary.txt');
      fs.writeFileSync(file, '# terms\nAGT = Agent ticket\nOAuth = Open Authorization\n');
      process.env.THINK_CURATION_GLOSSARY = file;
      const expected = [
        { term: 'AGT', expansion: 'Agent ticket' },
        { term: 'OAuth', expansion: 'Open Authorization' },
      ];
      const full = await curateOnce({ kind: 'github', pattern: 'org/repo' });
      expect(full.glossary).toEqual(expected);
      const brief = await curateOnce({ kind: 'github', pattern: 'org/repo', curation: 'brief' });
      expect(brief.glossary).toEqual(expected);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes no glossary when the variable is unset', async () => {
    const params = await curateOnce({ kind: 'github', pattern: 'org/repo' });
    expect('glossary' in params).toBe(false);
  });
});

describe('event curator: curation mode', () => {
  it('default (full): no curation mode is passed; the payload is decoded, redacted and keeps its discussion', async () => {
    const params = await curateOnce({ kind: 'github', pattern: 'org/repo' });
    expect('curation' in params).toBe(false);
    expect(params.sourceTags).toEqual(['github']);

    // The connector stores the payload as a JSON string. It reaches the
    // curator as the decoded object, so key-based redaction has keys to walk.
    const sent = JSON.parse(params.event.payload) as Record<string, unknown>;
    expect(sent).toMatchObject({ kind: 'pull_request.merged', number: 536, author: 'alice' });
    expect('comments' in sent).toBe(true);
    expect('reviews' in sent).toBe(true);
    expect(params.event.payload).toContain('please add a lock');
    expect(params.event.payload).not.toContain('carol@example.com');
    expect(params.event.title).toBe('Fix OAuth refresh race (AGT-123)');
  });

  it('brief on the subscription: brief mode with its word cap, and no comments or reviews in the payload', async () => {
    const params = await curateOnce({ kind: 'github', pattern: 'org/repo', curation: 'brief', max_words: 20 });
    expect(params.curation).toEqual({ mode: 'brief', maxWords: 20, reference: 'org/repo#536' });

    const sent = JSON.parse(params.event.payload) as Record<string, unknown>;
    expect(sent).toMatchObject({ kind: 'pull_request.merged', number: 536, author: 'alice' });
    expect(sent.title).toBe('Fix OAuth refresh race (AGT-123)');
    expect(sent.body).toBe('Serialises token writes.');
    expect('comments' in sent).toBe(false);
    expect('reviews' in sent).toBe(false);
    expect(params.event.payload).not.toContain('please add a lock');
    expect(params.event.payload).not.toContain('lgtm');
    // Redaction applies to the decoded payload in brief mode.
    expect(params.event.payload).not.toContain('carol@example.com');
    expect(params.event.title).toBe('Fix OAuth refresh race (AGT-123)');
  });

  it('brief without a word cap uses the default of 30', async () => {
    const params = await curateOnce({ kind: 'github', pattern: 'org/repo', curation: 'brief' });
    expect(params.curation).toEqual({ mode: 'brief', maxWords: 30, reference: 'org/repo#536' });
  });

  it('changing the mode on an existing subscription applies to its next event', async () => {
    const params = await curateOnce({ kind: 'github', pattern: 'org/repo' }, { curation: 'brief', max_words: 15 });
    expect(params.curation).toEqual({ mode: 'brief', maxWords: 15, reference: 'org/repo#536' });
  });

  it('THINK_GITHUB_CURATION=brief is the default for github subscriptions only', async () => {
    process.env.THINK_GITHUB_CURATION = 'brief';
    process.env.THINK_GITHUB_CURATION_MAX_WORDS = '18';
    const github = await curateOnce({ kind: 'github', pattern: 'org/repo' });
    expect(github.curation).toEqual({ mode: 'brief', maxWords: 18, reference: 'org/repo#536' });

    const linear = await curateOnce({ kind: 'linear', pattern: 'ENG' });
    expect('curation' in linear).toBe(false);
  });

  it('precedence: the subscription\'s own mode and cap win over the env defaults', async () => {
    process.env.THINK_GITHUB_CURATION = 'brief';
    process.env.THINK_GITHUB_CURATION_MAX_WORDS = '18';
    const full = await curateOnce({ kind: 'github', pattern: 'org/repo', curation: 'full' });
    expect('curation' in full).toBe(false);

    const capped = await curateOnce({ kind: 'github', pattern: 'org/repo', max_words: 40 });
    expect(capped.curation).toEqual({ mode: 'brief', maxWords: 40, reference: 'org/repo#536' });
  });
});

// ---------------------------------------------------------------------------
// Schema migration
// ---------------------------------------------------------------------------

describe('schema migration: subscription settings columns', () => {
  it('adds the three columns to an existing subscriptions table, leaving rows unset', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    // 3.3.0 shape: has cursor + redact_selectors, none of the settings columns.
    db.exec(`
      CREATE TABLE subscriptions (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL,
        pattern TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_polled_at TEXT,
        cursor TEXT,
        redact_selectors TEXT
      ) STRICT;
    `);
    db.prepare(
      'INSERT INTO subscriptions (id, kind, pattern, created_at, cursor, redact_selectors) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s1', 'github', 'org/repo', '2026-11-01T00:00:00.000Z', '{"issuesSince":"x"}', '["$.a"]');

    ensureSchema(db);
    ensureSchema(db); // idempotent

    const cols = (db.prepare("PRAGMA table_info('subscriptions')").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['event_kinds', 'curation', 'curation_max_words']));
    expect(db.prepare('SELECT * FROM subscriptions WHERE id = ?').get('s1')).toEqual({
      id: 's1',
      kind: 'github',
      pattern: 'org/repo',
      created_at: '2026-11-01T00:00:00.000Z',
      last_polled_at: null,
      cursor: '{"issuesSince":"x"}',
      redact_selectors: '["$.a"]',
      event_kinds: null,
      curation: null,
      curation_max_words: null,
    });
  });
});

import { randomUUID } from 'node:crypto';
import type { Database } from './db.js';
import type { Vault } from './vault/index.js';
import {
  decodeStoredEventKinds,
  normalizeEventKindsForConnector,
  parseBriefMaxWords,
  parseCurationMode,
  type CurationMode,
} from '../lib/subscription-settings.js';

/**
 * Admin operations for `think serve` subcommands (AGT-388).
 *
 * These helpers wrap the same sqlite tables the HTTP routes write to —
 * `subscriptions` and `source_credentials` via the vault — so an operator
 * can manage repos at runtime without restarting the proxy. The scheduler
 * reads the `subscriptions` table on every tick, so additions/removals
 * take effect within `THINK_POLL_INTERVAL_SECONDS`.
 *
 * Kept connector-agnostic (the operator passes `kind` as a string) so the
 * Linear/meeting connectors in later phases can reuse the same surface
 * without a second admin module.
 */

export interface SubscriptionRow {
  id: string;
  kind: string;
  pattern: string;
  created_at: string;
  last_polled_at: string | null;
  /** Ingest settings (think-cli#119); each is null when not set. */
  event_kinds: string[] | null;
  curation: CurationMode | null;
  max_words: number | null;
}

/**
 * Ingest settings as an admin caller gives them. An absent field is left
 * alone; `null` clears it back to "not set" (the env default, then the
 * built-in default).
 */
export interface SubscriptionSettingsInput {
  event_kinds?: string[] | null;
  curation?: string | null;
  max_words?: number | null;
}

interface RawSubscriptionRow {
  id: string;
  kind: string;
  pattern: string;
  created_at: string;
  last_polled_at: string | null;
  event_kinds: string | null;
  curation: string | null;
  curation_max_words: number | null;
}

const ROW_COLUMNS =
  'id, kind, pattern, created_at, last_polled_at, event_kinds, curation, curation_max_words';

function toRow(raw: RawSubscriptionRow): SubscriptionRow {
  return {
    id: raw.id,
    kind: raw.kind,
    pattern: raw.pattern,
    created_at: raw.created_at,
    last_polled_at: raw.last_polled_at,
    event_kinds: decodeStoredEventKinds(raw.event_kinds),
    curation: raw.curation === 'full' || raw.curation === 'brief' ? raw.curation : null,
    max_words: raw.curation_max_words,
  };
}

/**
 * Validate `input` for a subscription of connector `kind` and return the
 * column values to write, for the fields present. Throws
 * `SubscriptionSettingError` on an unknown event kind, an event-kind list on
 * a non-github subscription, an unknown curation mode, or an out-of-range
 * word cap — the same rules the HTTP route enforces.
 */
function settingsToColumns(
  kind: string,
  input: SubscriptionSettingsInput,
): { event_kinds?: string | null; curation?: string | null; curation_max_words?: number | null } {
  const out: { event_kinds?: string | null; curation?: string | null; curation_max_words?: number | null } = {};
  if (input.event_kinds !== undefined) {
    const kinds = normalizeEventKindsForConnector(kind, input.event_kinds);
    out.event_kinds = kinds === null ? null : JSON.stringify(kinds);
  }
  if (input.curation !== undefined) {
    out.curation = input.curation === null ? null : parseCurationMode(input.curation);
  }
  if (input.max_words !== undefined) {
    out.curation_max_words = input.max_words === null ? null : parseBriefMaxWords(input.max_words);
  }
  return out;
}

export interface AddSubscriptionResult {
  created: boolean;
  subscription: SubscriptionRow;
}

/**
 * Add a subscription `(kind, pattern)` if one doesn't already exist.
 * Idempotent: a second add with the same `(kind, pattern)` returns the
 * existing row with `created: false`. This is the right shape for a
 * CLI command — re-running `think serve subscribe github octo/widget`
 * after a typo'd unrelated flag shouldn't fail or duplicate the row.
 *
 * `opts.settings` (think-cli#119) applies to a NEW row only. An existing
 * row is returned untouched, settings and all — changing a live
 * subscription is `updateSubscriptionSettings`, an explicit act. The
 * settings are validated before anything is written, so a bad value throws
 * `SubscriptionSettingError` and creates nothing.
 */
export function addSubscription(
  db: Database,
  kind: string,
  pattern: string,
  opts: { now?: () => string; settings?: SubscriptionSettingsInput } = {},
): AddSubscriptionResult {
  const now = opts.now ?? (() => new Date().toISOString());
  const columns = settingsToColumns(kind, opts.settings ?? {});
  const existing = db
    .prepare(`SELECT ${ROW_COLUMNS} FROM subscriptions WHERE kind = ? AND pattern = ?`)
    .get(kind, pattern) as RawSubscriptionRow | undefined;
  if (existing) {
    return { created: false, subscription: toRow(existing) };
  }
  const raw: RawSubscriptionRow = {
    id: randomUUID(),
    kind,
    pattern,
    created_at: now(),
    last_polled_at: null,
    event_kinds: columns.event_kinds ?? null,
    curation: columns.curation ?? null,
    curation_max_words: columns.curation_max_words ?? null,
  };
  db.prepare(
    'INSERT INTO subscriptions (id, kind, pattern, created_at, event_kinds, curation, curation_max_words) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(raw.id, raw.kind, raw.pattern, raw.created_at, raw.event_kinds, raw.curation, raw.curation_max_words);
  return { created: true, subscription: toRow(raw) };
}

/**
 * Change the ingest settings of the subscription matched by `(kind,
 * pattern)` in place (think-cli#119). Only the fields present in `settings`
 * change; `null` clears one. The row's cursor, redact selectors and stored
 * credential are untouched. Returns the updated row, or `null` when no
 * subscription matches. Throws `SubscriptionSettingError` on an invalid
 * value, before anything is written.
 */
export function updateSubscriptionSettings(
  db: Database,
  kind: string,
  pattern: string,
  settings: SubscriptionSettingsInput,
): SubscriptionRow | null {
  const columns = settingsToColumns(kind, settings);
  const existing = db
    .prepare(`SELECT ${ROW_COLUMNS} FROM subscriptions WHERE kind = ? AND pattern = ?`)
    .get(kind, pattern) as RawSubscriptionRow | undefined;
  if (!existing) return null;
  const next: RawSubscriptionRow = { ...existing, ...columns };
  db.prepare(
    'UPDATE subscriptions SET event_kinds = ?, curation = ?, curation_max_words = ? WHERE id = ?',
  ).run(next.event_kinds, next.curation, next.curation_max_words, next.id);
  return toRow(next);
}

/**
 * Remove the subscription with the given `(kind, pattern)`. Returns the
 * deleted row if one existed, or `null` if no match. Cascades via the
 * `events.subscription_id` FK (events for the sub are dropped too) and
 * the `source_credentials.subscription_id` FK (stored PAT is dropped).
 */
export function removeSubscription(
  db: Database,
  kind: string,
  pattern: string,
): SubscriptionRow | null {
  const existing = db
    .prepare(`SELECT ${ROW_COLUMNS} FROM subscriptions WHERE kind = ? AND pattern = ?`)
    .get(kind, pattern) as RawSubscriptionRow | undefined;
  if (!existing) return null;
  db.prepare('DELETE FROM subscriptions WHERE id = ?').run(existing.id);
  return toRow(existing);
}

/**
 * List subscriptions grouped by `kind`. Used by `think serve status` to
 * give the operator a one-shot view of "what is this proxy actually
 * polling". Each group's rows are ordered by `created_at ASC` so the
 * oldest sub for each kind appears first (mirrors `GET /v1/subscriptions`).
 */
export function listSubscriptionsByKind(
  db: Database,
): Record<string, SubscriptionRow[]> {
  const rows = (
    db
      .prepare(`SELECT ${ROW_COLUMNS} FROM subscriptions ORDER BY kind ASC, created_at ASC`)
      .all() as unknown as RawSubscriptionRow[]
  ).map(toRow);
  const grouped: Record<string, SubscriptionRow[]> = {};
  for (const r of rows) {
    if (!grouped[r.kind]) grouped[r.kind] = [];
    grouped[r.kind].push(r);
  }
  return grouped;
}

/**
 * Store a credential plaintext against the subscription matched by
 * `(kind, pattern)`. Throws if no matching subscription exists — the
 * operator typically `subscribe`s first, then `creds add`s.
 *
 * Returns the subscription_id the credential was stored against so the
 * CLI can surface a confirmation message including the id.
 */
export function setSubscriptionCredential(
  db: Database,
  vault: Vault,
  kind: string,
  pattern: string,
  plaintext: string,
): string {
  if (plaintext.length === 0) {
    // Mirror the route-level guard. The vault itself accepts empty
    // strings; we reject here so the operator gets a clear error
    // instead of silently storing an empty PAT.
    throw new Error('credential must be a non-empty string');
  }
  const sub = db
    .prepare('SELECT id FROM subscriptions WHERE kind = ? AND pattern = ?')
    .get(kind, pattern) as { id: string } | undefined;
  if (!sub) {
    throw new Error(
      `no subscription found for kind=${kind} pattern=${pattern}; run \`think serve subscribe ${kind} ${pattern}\` first`,
    );
  }
  vault.store(db, sub.id, plaintext);
  return sub.id;
}

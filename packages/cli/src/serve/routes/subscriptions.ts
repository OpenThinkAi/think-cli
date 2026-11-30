import { Hono } from 'hono';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { Database } from '../db.js';
import {
  MAX_REDACT_SELECTORS,
  MAX_SELECTOR_LENGTH,
  parseSelector,
} from '../../lib/subscribe-redact.js';
import {
  CURATION_MODES,
  GITHUB_EVENT_KINDS,
  MAX_BRIEF_MAX_WORDS,
  MIN_BRIEF_MAX_WORDS,
  SubscriptionSettingError,
  decodeStoredEventKinds,
  normalizeEventKindsForConnector,
} from '../../lib/subscription-settings.js';

/**
 * Per-subscription ingest settings (think-cli#119), accepted on create and on
 * `PATCH /v1/subscriptions/:id`. Each field is optional; on PATCH an absent
 * field is left as it is and an explicit `null` clears it back to "not set"
 * (the proxy-wide env default, then the built-in default).
 *
 * The shape is checked here; the kind names in `event_kinds` are checked
 * against the connector by `checkEventKinds`, so the error can name the valid
 * kinds in plain words.
 */
const settingsShape = {
  event_kinds: z.array(z.string().max(64)).max(GITHUB_EVENT_KINDS.length * 4).nullable().optional(),
  curation: z.enum(CURATION_MODES).nullable().optional(),
  max_words: z.number().int().min(MIN_BRIEF_MAX_WORDS).max(MAX_BRIEF_MAX_WORDS).nullable().optional(),
};

const createSchema = z.object({
  kind: z.string().trim().min(1),
  pattern: z.string().trim().min(1),
  ...settingsShape,
});

const updateSchema = z.strictObject(settingsShape);

/** Plain-words message for a settings body that failed the shape check. */
function settingsShapeError(issues: readonly { path: PropertyKey[] }[]): string | null {
  const field = issues[0]?.path[0];
  if (field === 'curation') return `curation must be one of: ${CURATION_MODES.join(', ')} (or null to clear)`;
  if (field === 'max_words') {
    return `max_words must be an integer from ${MIN_BRIEF_MAX_WORDS} to ${MAX_BRIEF_MAX_WORDS} (or null to clear)`;
  }
  if (field === 'event_kinds') {
    return `event_kinds must be a list of event kinds (valid kinds: ${GITHUB_EVENT_KINDS.join(', ')}) or null to clear`;
  }
  return null;
}

/**
 * Validate `event_kinds` for a subscription of connector `kind`. Returns the
 * normalized list (or null to clear), or an error message. Only the GitHub
 * connector has filterable kinds.
 */
function checkEventKinds(
  kind: string,
  eventKinds: string[] | null,
): { ok: true; value: string[] | null } | { ok: false; error: string } {
  try {
    return { ok: true, value: normalizeEventKindsForConnector(kind, eventKinds) };
  } catch (err) {
    if (err instanceof SubscriptionSettingError) return { ok: false, error: err.message };
    throw err;
  }
}

/**
 * Per-subscription redact selectors (AGT-2337). Each selector must parse
 * under the JSONPath subset `parseSelector` accepts; an empty array clears
 * them. Bounded so a client can't store an unbounded blob on the proxy.
 */
const redactSchema = z.object({
  selectors: z
    .array(
      z
        .string()
        .max(MAX_SELECTOR_LENGTH)
        .refine((s) => parseSelector(s) !== null, {
          message: 'unsupported selector (use `$.a.b.c` or `a.b.c`; no indices, wildcards, or filters)',
        }),
    )
    .max(MAX_REDACT_SELECTORS),
});

interface SubscriptionRow {
  id: string;
  kind: string;
  pattern: string;
  created_at: string;
  last_polled_at: string | null;
  event_kinds: string | null;
  curation: string | null;
  curation_max_words: number | null;
}

const SUBSCRIPTION_COLUMNS =
  'id, kind, pattern, created_at, last_polled_at, event_kinds, curation, curation_max_words';

/** The API shape of a subscription. The three settings are null when not set. */
function present(row: SubscriptionRow) {
  return {
    id: row.id,
    kind: row.kind,
    pattern: row.pattern,
    created_at: row.created_at,
    last_polled_at: row.last_polled_at,
    event_kinds: decodeStoredEventKinds(row.event_kinds),
    curation: row.curation === 'full' || row.curation === 'brief' ? row.curation : null,
    max_words: row.curation_max_words,
  };
}

export function subscriptionsRoute(db: Database): Hono {
  const route = new Hono();

  route.post('/v1/subscriptions', async (c) => {
    let json: unknown;
    try {
      json = await c.req.json();
    } catch {
      return c.json({ error: 'invalid json body' }, 400);
    }
    const parsed = createSchema.safeParse(json);
    if (!parsed.success) {
      const settingsError = settingsShapeError(parsed.error.issues);
      return c.json({ error: settingsError ?? 'invalid body', detail: parsed.error.issues }, 400);
    }
    const kinds = checkEventKinds(parsed.data.kind, parsed.data.event_kinds ?? null);
    if (!kinds.ok) return c.json({ error: kinds.error }, 400);
    const row: SubscriptionRow = {
      id: randomUUID(),
      kind: parsed.data.kind,
      pattern: parsed.data.pattern,
      created_at: new Date().toISOString(),
      last_polled_at: null,
      event_kinds: kinds.value === null ? null : JSON.stringify(kinds.value),
      curation: parsed.data.curation ?? null,
      curation_max_words: parsed.data.max_words ?? null,
    };
    db.prepare(
      'INSERT INTO subscriptions (id, kind, pattern, created_at, event_kinds, curation, curation_max_words) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(row.id, row.kind, row.pattern, row.created_at, row.event_kinds, row.curation, row.curation_max_words);
    c.header('Location', `/v1/subscriptions/${row.id}`);
    return c.json({ subscription: present(row) }, 201);
  });

  route.get('/v1/subscriptions', (c) => {
    const rows = db
      .prepare(`SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions ORDER BY created_at ASC`)
      .all() as unknown as SubscriptionRow[];
    return c.json({ subscriptions: rows.map(present) });
  });

  route.get('/v1/subscriptions/:id', (c) => {
    const row = db
      .prepare(`SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions WHERE id = ?`)
      .get(c.req.param('id')) as SubscriptionRow | undefined;
    if (!row) return c.json({ error: 'subscription not found' }, 404);
    return c.json({ subscription: present(row) });
  });

  // Change a subscription's ingest settings in place (think-cli#119): which
  // event kinds it ingests, and whether its events are curated in full or as
  // one brief line. Only the fields present in the body change; `null` clears
  // a field back to "not set". Nothing else on the row is touched — the
  // cursor, the redact selectors and the stored credential all stay — which
  // is the point: removing and re-adding a subscription would cascade the
  // credential away.
  //
  // A changed setting applies from the next poll (event kinds) and the next
  // curation pass (curation mode). Events a filter skipped are not ingested
  // later if the filter is widened: the poll cursor has already moved past
  // them.
  route.patch('/v1/subscriptions/:id', async (c) => {
    const id = c.req.param('id');
    let json: unknown;
    try {
      json = await c.req.json();
    } catch {
      return c.json({ error: 'invalid json body' }, 400);
    }
    const parsed = updateSchema.safeParse(json);
    if (!parsed.success) {
      const settingsError = settingsShapeError(parsed.error.issues);
      return c.json(
        {
          error: settingsError ?? 'invalid body (accepted fields: event_kinds, curation, max_words)',
          detail: parsed.error.issues,
        },
        400,
      );
    }
    const data = parsed.data;
    if (data.event_kinds === undefined && data.curation === undefined && data.max_words === undefined) {
      return c.json({ error: 'nothing to change (give event_kinds, curation or max_words)' }, 400);
    }

    const existing = db
      .prepare(`SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions WHERE id = ?`)
      .get(id) as SubscriptionRow | undefined;
    if (!existing) return c.json({ error: 'subscription not found' }, 404);

    const next: SubscriptionRow = { ...existing };
    if (data.event_kinds !== undefined) {
      const kinds = checkEventKinds(existing.kind, data.event_kinds);
      if (!kinds.ok) return c.json({ error: kinds.error }, 400);
      next.event_kinds = kinds.value === null ? null : JSON.stringify(kinds.value);
    }
    if (data.curation !== undefined) next.curation = data.curation;
    if (data.max_words !== undefined) next.curation_max_words = data.max_words;

    db.prepare(
      'UPDATE subscriptions SET event_kinds = ?, curation = ?, curation_max_words = ? WHERE id = ?',
    ).run(next.event_kinds, next.curation, next.curation_max_words, id);
    return c.json({ subscription: present(next) });
  });

  // Replace the subscription's redact selectors (AGT-2337). The terminal-
  // event curator applies them, after the baseline PII strip, to every
  // event payload of this subscription before the LLM sees it.
  route.put('/v1/subscriptions/:id/redact', async (c) => {
    const id = c.req.param('id');
    let json: unknown;
    try {
      json = await c.req.json();
    } catch {
      return c.json({ error: 'invalid json body' }, 400);
    }
    const parsed = redactSchema.safeParse(json);
    if (!parsed.success) {
      return c.json({ error: 'invalid body', detail: parsed.error.issues }, 400);
    }
    const selectors = parsed.data.selectors.map((s) => s.trim());
    const result = db
      .prepare('UPDATE subscriptions SET redact_selectors = ? WHERE id = ?')
      .run(selectors.length === 0 ? null : JSON.stringify(selectors), id);
    if (result.changes === 0) {
      return c.json({ error: 'subscription not found' }, 404);
    }
    return c.json({ id, redact_selectors: selectors });
  });

  route.delete('/v1/subscriptions/:id', (c) => {
    const result = db
      .prepare('DELETE FROM subscriptions WHERE id = ?')
      .run(c.req.param('id'));
    if (result.changes === 0) {
      return c.json({ error: 'subscription not found' }, 404);
    }
    return c.body(null, 204);
  });

  return route;
}

import type {
  EventInput,
  PollContext,
  PollResult,
  SourceConnector,
  VerifyCredentialResult,
} from './types.js';

/**
 * Slack source connector (AGT-394). Emits one `thread.closed` terminal
 * event per thread that the team has marked "settled" via a designated
 * closing reaction on the thread root — plus one `huddle.transcript` event
 * per huddle or transcript file found in that thread.
 *
 * Why reaction-driven, not state-transition driven
 * -------------------------------------------------
 * Slack threads have no native "closed" state — they just go quiet. To
 * keep capture opt-in and operator-controlled, the convention is:
 *
 *     a designated reaction (default `:lock:`) on the thread ROOT
 *     means "this thread is settled — curate it now."
 *
 * Teams that don't adopt the convention get nothing — same shape as the
 * GitHub-PR-merge signal: no terminal event without a deliberate human
 * action. The closing emoji is configurable via the
 * `THINK_SLACK_CLOSING_REACTION` env var; default is `lock`. (Bare name,
 * no colons — Slack's reaction `name` field is colon-less.)
 *
 * Subscription pattern is `<workspace>` — a free-form label the operator
 * picks (e.g. `acme`, `T01234`). It only flows through to the
 * `episodeKey`, so two proxies pointed at the same workspace can use
 * different labels without colliding. The framework hands the pattern in
 * via `PollContext`, so a single registered connector instance services
 * every Slack subscription.
 *
 * Polling strategy
 * ----------------
 * Slack's RTM is deprecated and the Events API requires a public webhook
 * endpoint the proxy doesn't have. So the connector polls. Per tick:
 *
 *   1. `users.conversations` lists channels the bot user is a member of.
 *      (The bot has to be invited — Slack returns nothing for channels
 *      the bot isn't in, which is the access-control surface.)
 *   2. For each channel, `conversations.history` returns the most recent
 *      page of top-level messages.
 *   3. For each thread-root message whose `reactions[]` includes the
 *      closing reaction, the connector checks the cursor's
 *      `emittedThreadKeys`. If not yet emitted, it fetches the full
 *      thread via `conversations.replies` and emits one terminal event
 *      keyed `slack:<workspace>:<channel>:<thread-ts>`.
 *
 * The `emittedThreadKeys` set in the cursor caps thread re-emission. The
 * proxy's `events_sub_id_unique` index is the dedup floor below the
 * cap — a key that falls out of the FIFO window and the same thread
 * resurfaces gets dropped at insert time.
 *
 * Cursor shape
 * ------------
 * No reaction-event timestamp exists on the `reactions[]` array (Slack
 * doesn't expose per-reaction-add timestamps), so we can't advance a
 * monotonic `since`. We track which thread roots we've already emitted
 * instead. A page-1-only `conversations.history` scan keeps the cost
 * bounded: high-volume channels will scroll past old roots, but those
 * already have an emitted key and are caught by the dedup index even on
 * a future re-scroll.
 *
 * Rate limiting
 * -------------
 * Slack rate limits are method-tier-based. `conversations.history` and
 * `conversations.replies` are Tier 3 (~50/min per workspace). On 429 we
 * read `Retry-After` and throw `SlackRateLimitError` so the scheduler
 * records an `error` outcome without bumping `last_polled_at`. Slack
 * also surfaces rate-limit failures via the `ok: false` envelope with
 * `error: 'ratelimited'` — handled equivalently.
 *
 * User resolution
 * ---------------
 * Thread participants are emitted as user IDs, to keep the per-poll API
 * budget predictable. Huddle transcript speakers are the exception: they
 * are resolved to display names via `users.info` (needs `users:read`;
 * degrades to the raw id), one call per distinct speaker per huddle.
 *
 * Tests pass `fetchImpl`, `now`, and `closingReaction` to make HTTP,
 * time, and the convention injectable without spinning up a real Slack.
 */

export interface SlackCursor {
  /**
   * Episode keys we've already emitted a terminal event for. Capped via
   * `closedThreadMemorySize` (FIFO). Below the cap, dedup falls through
   * to the events table's unique index.
   */
  emittedThreadKeys?: string[];
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface CreateSlackConnectorOptions {
  /** HTTP impl. Defaults to global `fetch`. Tests inject a stub. */
  fetchImpl?: FetchFn;
  /** Base URL override for tests. Defaults to `https://slack.com/api`. */
  baseUrl?: string;
  /** Clock seam for tests; defaults to `() => new Date()`. */
  now?: () => Date;
  /**
   * Closing reaction name (no colons). Defaults to the
   * `THINK_SLACK_CLOSING_REACTION` env var, then `lock`. Tests pass
   * this explicitly to avoid env coupling.
   */
  closingReaction?: string;
  /** Max thread keys retained in cursor. Defaults to 500. */
  closedThreadMemorySize?: number;
}

export class SlackRateLimitError extends Error {
  readonly resetAt: Date;
  constructor(resetAt: Date) {
    super(`slack rate-limited until ${resetAt.toISOString()}`);
    this.name = 'SlackRateLimitError';
    this.resetAt = resetAt;
  }
}

interface SlackReaction {
  name: string;
  users?: string[];
  count?: number;
}

/**
 * Subset of a Slack file object as it rides inline on `conversations.history`
 * / `conversations.replies` messages. Slack includes `url_private*` on the
 * inline object, so downloading a `.vtt` or canvas needs no extra `files.info`
 * hop. (The native huddle transcript does — see `fetchNativeTranscript`.)
 */
interface SlackFile {
  id: string;
  /** Filename incl. extension, e.g. `EEP - data strategy.vtt`. */
  name?: string;
  /** Human title; for AI-notes canvases this is `:headphones: Huddle notes: …`. */
  title?: string;
  /** Slack's coarse type bucket: `text`, `quip` (canvas), `huddle_transcript`, … */
  filetype?: string;
  mimetype?: string;
  /** Authenticated download URLs on `files.slack.com`. */
  url_private?: string;
  url_private_download?: string;
  /**
   * Set on an AI huddle-notes canvas: the id of the huddle's native
   * `huddle_transcript` file. See `fetchNativeTranscript`.
   */
  huddle_transcript_file_id?: string;
}

/** One utterance in `files.info?include_transcription=true` → `huddle_transcription.lines`. */
interface HuddleTranscriptLine {
  contents?: string;
  start_time_ms?: number;
  /** Absent when Slack couldn't attribute the utterance to a speaker. */
  user_id?: string;
}

interface SlackMessage {
  ts: string;
  thread_ts?: string;
  user?: string;
  username?: string;
  bot_id?: string;
  text?: string;
  reactions?: SlackReaction[];
  subtype?: string;
  files?: SlackFile[];
}

interface SlackChannel {
  id: string;
  name?: string;
  is_archived?: boolean;
}

const DEFAULT_BASE_URL = 'https://slack.com/api';
const DEFAULT_CLOSED_THREAD_MEMORY = 500;
const DEFAULT_CLOSING_REACTION = 'lock';
const HISTORY_PAGE_SIZE = 100;
const CHANNELS_PAGE_SIZE = 200;

// Cap the transcript text we ship in a single event's payload. The curator
// pretty-prints the whole payload into one prompt, so an unbounded multi-hour
// transcript could blow the model's context. A half-MB cap (~125k tokens) is
// generous for real huddles; on overflow we slice and flag `truncated: true`.
const MAX_TRANSCRIPT_CHARS = 500_000;

/**
 * Transcript-bearing files that appear in a channel after a meeting/huddle:
 *
 *   - `verbatim`: speaker-labeled dialogue. Either a `.vtt` someone attached to
 *     the thread (format `vtt`), or Slack's native huddle transcript reached
 *     through the AI-notes canvas (format `huddle_transcript`).
 *   - `summary`: the AI huddle-notes `quip` canvas (topics/decisions/action
 *     items). Always produced for an AI-notes huddle, but lossy — a fallback
 *     when no verbatim transcript exists.
 *
 * NOTE: Slack does NOT post a `.vtt` into the channel for a huddle, and the
 * native `huddle_transcript` file is shared only into the canvas's internal
 * channel, so a bot token 302s on its *download*. Its text is still reachable:
 * the canvas names it in `huddle_transcript_file_id`, and `files.info` on that
 * id with `include_transcription=true` returns the utterances inline. See
 * `fetchNativeTranscript`.
 */
type TranscriptFidelity = 'verbatim' | 'summary';
type TranscriptFormat = 'vtt' | 'canvas' | 'huddle_transcript';

interface ClassifiedTranscript {
  file: SlackFile;
  fidelity: TranscriptFidelity;
  format: TranscriptFormat;
}

/** Classify a file as a transcript artifact, or `null` if it isn't one. */
function classifyTranscriptFile(f: SlackFile): ClassifiedTranscript | null {
  const name = (f.name ?? '').toLowerCase();
  if (name.endsWith('.vtt')) return { file: f, fidelity: 'verbatim', format: 'vtt' };
  // NOTE: `.srt` is intentionally NOT matched. A `.vtt` here is one someone
  // attached by hand (Slack itself posts neither format); the ones seen use
  // `<v Speaker>` voice spans, and `.srt` has not been observed. Rather than
  // ship raw SRT (sequence numbers + timing lines) as if it were normalized
  // `verbatim` text, we skip it until one turns up, at which point an
  // `srtToTranscript` normalizer should be added.
  // AI huddle-notes canvas. Match on the title marker rather than bare
  // `filetype === 'quip'` so we don't sweep in unrelated canvases someone
  // happened to attach to a settled thread.
  if (f.filetype === 'quip' && /huddle notes/i.test(f.title ?? '')) {
    return { file: f, fidelity: 'summary', format: 'canvas' };
  }
  return null;
}

/**
 * Normalize a WebVTT transcript to speaker-turn plaintext. Slack's huddle
 * `.vtt` uses `<v Speaker Name>text</v>` voice spans with uuid cue ids and
 * `00:00:12.426 --> 00:00:16.339` timing lines; we keep only the spoken text,
 * collapse it to `Speaker: text` turns, and merge consecutive same-speaker
 * cues so the curator reads dialogue, not subtitle fragments.
 */
export function vttToTranscript(vtt: string): string {
  const lines = vtt.split(/\r?\n/);
  const out: string[] = [];
  let lastSpeaker: string | null = null;
  for (const line of lines) {
    const m = line.match(/^<v\s+([^>]+)>([\s\S]*?)<\/v>\s*$/);
    if (!m) continue;
    const speaker = m[1].trim();
    const text = m[2].trim();
    if (!text) continue;
    if (speaker === lastSpeaker && out.length > 0) {
      out[out.length - 1] += ' ' + text;
    } else {
      out.push(`${speaker}: ${text}`);
      lastSpeaker = speaker;
    }
  }
  // Fallback for VTT without voice spans: drop the header, cue-id, and timing
  // lines and keep the remaining caption text.
  if (out.length === 0) {
    for (const line of lines) {
      const t = line.trim();
      if (!t || t === 'WEBVTT' || t.includes('-->')) continue;
      if (/^[0-9a-f-]+(\/\d+-?\d*)?$/i.test(t)) continue; // cue identifier
      out.push(t);
    }
  }
  return out.join('\n');
}

const UNKNOWN_SPEAKER = 'Unknown';

/**
 * Normalize a native huddle transcript's utterances to the same `Speaker: text`
 * turns `vttToTranscript` produces. `nameOf` maps a Slack user id to a display
 * name; an utterance Slack couldn't attribute has no `user_id` and reads as
 * `Unknown`. Consecutive same-speaker utterances merge into one turn.
 */
export function huddleLinesToTranscript(
  lines: HuddleTranscriptLine[],
  nameOf: (userId: string) => string,
): string {
  // Slack returns utterances in order; sort anyway so a reordered response
  // can't scramble the dialogue. `sort` is stable, so ties keep Slack's order.
  const ordered = [...lines].sort((a, b) => (a.start_time_ms ?? 0) - (b.start_time_ms ?? 0));
  const out: string[] = [];
  let lastSpeaker: string | null = null;
  for (const line of ordered) {
    const text = (line.contents ?? '').trim();
    if (!text) continue;
    const speaker = line.user_id ? nameOf(line.user_id) : UNKNOWN_SPEAKER;
    if (speaker === lastSpeaker && out.length > 0) {
      out[out.length - 1] += ' ' + text;
    } else {
      out.push(`${speaker}: ${text}`);
      lastSpeaker = speaker;
    }
  }
  return out.join('\n');
}

/** Strip an AI-notes canvas's HTML to readable plaintext. */
export function canvasHtmlToText(html: string): string {
  // Decode entities FIRST, then strip tags. Order is load-bearing: a canvas
  // body can carry entity-encoded markup (e.g. `&lt;script&gt;…&lt;/script&gt;`)
  // that, if tags were stripped before decoding, would survive every strip pass
  // (no raw `<`/`>` to match) and exit as a literal `<script>…</script>` string
  // injected into the curator LLM's prompt. Decoding first means the strip
  // passes see real `<`/`>` and remove the markup. `&amp;` must decode first
  // within this group so `&amp;lt;` → `&lt;` → `<` chains collapse correctly.
  const decoded = html
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
  return decoded
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * True only for an `https:` URL on a `*.slack.com` host (e.g.
 * `files.slack.com`). Gate for attaching the bot token to a file
 * download, whose URL comes from message metadata rather than from us.
 */
export function isSlackFileUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host.endsWith('.slack.com');
}

function normalizeReactionName(raw: string): string {
  // Operators sometimes paste `:lock:` from Slack's emoji picker. Slack's
  // API uses the bare name. Strip leading/trailing colons defensively so
  // either form works.
  return raw.replace(/^:+|:+$/g, '').trim();
}

function parsePattern(pattern: string): string {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) {
    throw new Error('slack connector: pattern (workspace label) must be non-empty');
  }
  if (/\s/.test(trimmed)) {
    // Whitespace in the episodeKey component would be ugly and likely a
    // copy-paste mistake. Reject early with a clear message.
    throw new Error(
      `slack connector: pattern must be a single workspace label without whitespace, got ${JSON.stringify(pattern)}`,
    );
  }
  return trimmed;
}

export function createSlackConnector(
  opts: CreateSlackConnectorOptions = {},
): SourceConnector<SlackCursor> {
  const baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
  const now = opts.now ?? (() => new Date());
  const closingReaction = normalizeReactionName(
    opts.closingReaction ??
      process.env.THINK_SLACK_CLOSING_REACTION ??
      DEFAULT_CLOSING_REACTION,
  );
  const memorySize = opts.closedThreadMemorySize ?? DEFAULT_CLOSED_THREAD_MEMORY;
  // Defer the global-fetch lookup to call time so test environments that
  // patch globalThis.fetch after this module loads still get picked up.
  const fetchImpl: FetchFn = opts.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));

  async function slackFetch(
    token: string,
    method: string,
    query: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    const url = new URL(`${baseUrl}/${method}`);
    for (const [k, v] of Object.entries(query)) {
      url.searchParams.set(k, v);
    }
    const res = await fetchImpl(url.toString(), {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': 'open-think-server',
      },
    });

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('Retry-After') ?? '30');
      throw new SlackRateLimitError(new Date(now().getTime() + retryAfter * 1000));
    }
    if (!res.ok) {
      throw new Error(`slack ${method}: ${res.status} ${res.statusText}`);
    }

    const json = (await res.json()) as Record<string, unknown>;
    if (json.ok !== true) {
      const errorCode = String(json.error ?? 'unknown_error');
      if (errorCode === 'ratelimited') {
        const retryAfter = Number(res.headers.get('Retry-After') ?? '30');
        throw new SlackRateLimitError(new Date(now().getTime() + retryAfter * 1000));
      }
      // `missing_scope` / `invalid_auth` / `not_in_channel` / etc. surface
      // verbatim — actionable for the operator without leaking the token.
      throw new Error(`slack ${method}: ${errorCode}`);
    }
    return json;
  }

  async function listBotChannels(token: string): Promise<SlackChannel[]> {
    // `users.conversations` with no `user=` defaults to the auth'd user —
    // for a bot token that's the bot user. Single page only (cap at
    // CHANNELS_PAGE_SIZE) to keep per-poll cost bounded. Bots in >200
    // channels is rare for the opt-in adoption model; if it becomes a
    // problem the cursor will need a channel-pagination shape.
    const json = await slackFetch(token, 'users.conversations', {
      types: 'public_channel,private_channel',
      exclude_archived: 'true',
      limit: String(CHANNELS_PAGE_SIZE),
    });
    return (json.channels as SlackChannel[]) ?? [];
  }

  async function listChannelHistory(
    token: string,
    channelId: string,
  ): Promise<SlackMessage[]> {
    const json = await slackFetch(token, 'conversations.history', {
      channel: channelId,
      limit: String(HISTORY_PAGE_SIZE),
    });
    return (json.messages as SlackMessage[]) ?? [];
  }

  async function listThreadReplies(
    token: string,
    channelId: string,
    threadTs: string,
  ): Promise<{ messages: SlackMessage[]; hasMore: boolean }> {
    // TODO(pagination): Single-page fetch. Threads longer than HISTORY_PAGE_SIZE
    // (100) get their tail dropped; `has_more` is surfaced in the payload so
    // downstream consumers (and the curator) can flag the memory as partial.
    const json = await slackFetch(token, 'conversations.replies', {
      channel: channelId,
      ts: threadTs,
      limit: String(HISTORY_PAGE_SIZE),
    });
    const messages = (json.messages as SlackMessage[]) ?? [];
    const hasMore = json.has_more === true;
    return { messages, hasMore };
  }

  function isThreadRoot(msg: SlackMessage): boolean {
    // A Slack message is a thread root when either it has no `thread_ts`
    // (no replies yet) or `thread_ts === ts` (it IS the root). Replies
    // carry `thread_ts !== ts`. We only emit on roots — the closing
    // reaction goes on the root by convention.
    return !msg.thread_ts || msg.thread_ts === msg.ts;
  }

  function hasClosingReaction(msg: SlackMessage): boolean {
    return (msg.reactions ?? []).some((r) => r.name === closingReaction);
  }

  function shapeMessage(m: SlackMessage) {
    return {
      ts: m.ts,
      user: m.user ?? null,
      username: m.username ?? null,
      bot_id: m.bot_id ?? null,
      text: m.text ?? '',
      subtype: m.subtype ?? null,
    };
  }

  function collectParticipants(messages: SlackMessage[]): string[] {
    const set = new Set<string>();
    for (const m of messages) {
      if (m.user) set.add(m.user);
    }
    return [...set];
  }

  function tsToIso(ts: string): string | null {
    // Slack ts is `<unix-seconds>.<microseconds>`. Convert to ISO for
    // a human-readable time-range in the payload.
    const secs = Number.parseFloat(ts);
    if (!Number.isFinite(secs)) return null;
    return new Date(secs * 1000).toISOString();
  }

  function buildClosedThreadEvent(
    workspace: string,
    channel: SlackChannel,
    root: SlackMessage,
    messages: SlackMessage[],
    hasMore: boolean,
  ): EventInput {
    const participants = collectParticipants(messages);
    const firstTs = messages[0]?.ts ?? root.ts;
    const lastTs = messages[messages.length - 1]?.ts ?? root.ts;
    const episodeKey = `slack:${workspace}:${channel.id}:${root.ts}`;
    return {
      id: episodeKey + ':closed',
      episodeKey,
      terminal: true,
      // The thread root's creation time — the chronological anchor for
      // "when this conversation happened" (matches root.ts in episodeKey).
      // Slack exposes no per-reaction timestamp, so the settle moment
      // (closing reaction added) isn't available; the root time is the stable,
      // deterministic choice. `?? undefined` keeps a malformed ts from
      // stamping the memory — the writer falls back to insertion time.
      // This is what makes future old-Slack backfill land threads at their
      // real dates instead of clustering at import time.
      occurredAt: tsToIso(root.ts) ?? undefined,
      payload: JSON.stringify({
        kind: 'thread.closed',
        workspace,
        channel_id: channel.id,
        channel_name: channel.name ?? null,
        thread_ts: root.ts,
        closing_reaction: closingReaction,
        participants,
        message_count: messages.length,
        // True when the thread has more replies beyond `HISTORY_PAGE_SIZE`
        // that we didn't fetch in v1. Curator + downstream consumers can
        // flag the memory as partial when this is set.
        has_more: hasMore,
        started_at: tsToIso(firstTs),
        ended_at: tsToIso(lastTs),
        messages: messages.map(shapeMessage),
        final_state: 'closed',
      }),
    };
  }

  /**
   * Download a file's content from `files.slack.com`. Returns the body text on
   * a clean 200, or `null` on any non-200. `redirect: 'manual'` is the crux:
   * a file the bot can't access (e.g. Slack's native `huddle_transcript`, which
   * is shared only into the canvas's internal channel) responds `302` toward a
   * login page — without `manual` we'd silently follow it and parse the login
   * HTML as if it were the transcript. Treating any non-200 as "skip" keeps
   * those walled files from poisoning a memory.
   *
   * NOTE: this bypasses `slackFetch` on purpose — that helper expects the
   * `api.slack.com` JSON envelope (`{ ok, ... }`), whereas file bodies are raw
   * bytes served from a different host.
   */
  async function fetchFileContent(token: string, file: SlackFile): Promise<string | null> {
    const url = file.url_private_download ?? file.url_private;
    if (!url) return null;
    // The URL comes from message file metadata; never hand the bot token to a
    // host that isn't Slack's own (https on a *.slack.com host).
    if (!isSlackFileUrl(url)) return null;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          'User-Agent': 'open-think-server',
        },
        redirect: 'manual',
      });
    } catch {
      return null;
    }
    if (res.status !== 200) return null;
    try {
      return await res.text();
    } catch {
      return null;
    }
  }

  /**
   * Resolve a Slack user id to a display name for a transcript turn. Needs
   * `users:read`; on any failure other than a rate limit (missing scope,
   * deactivated user) the raw id stands in, so attribution degrades rather
   * than the transcript being dropped.
   */
  async function resolveUserName(token: string, userId: string): Promise<string> {
    try {
      const json = await slackFetch(token, 'users.info', { user: userId });
      const user = json.user as
        | { name?: string; real_name?: string; profile?: { display_name?: string } }
        | undefined;
      return user?.real_name || user?.profile?.display_name || user?.name || userId;
    } catch (err) {
      if (err instanceof SlackRateLimitError) throw err;
      return userId;
    }
  }

  /**
   * Read a huddle's native verbatim transcript. The `huddle_transcript` file's
   * download 302s for a bot token, but `files.info` with
   * `include_transcription=true` returns the utterances inline as
   * `file.huddle_transcription.lines` — without the flag that object is `{}`.
   * Needs only `files:read`.
   *
   * The flag is undocumented (it is what Slack's own client sends), so every
   * failure other than a rate limit returns `null` and the caller falls back to
   * the AI-notes canvas: if Slack withdraws it, ingestion reverts to summaries
   * rather than breaking the poll.
   */
  async function fetchNativeTranscript(
    token: string,
    fileId: string,
  ): Promise<{ transcript: string; speakers: string[] } | null> {
    let lines: HuddleTranscriptLine[];
    try {
      const json = await slackFetch(token, 'files.info', {
        file: fileId,
        include_transcription: 'true',
      });
      const file = json.file as { huddle_transcription?: { lines?: unknown } } | undefined;
      const raw = file?.huddle_transcription?.lines;
      if (!Array.isArray(raw) || raw.length === 0) return null;
      lines = raw as HuddleTranscriptLine[];
    } catch (err) {
      if (err instanceof SlackRateLimitError) throw err;
      return null;
    }

    const names = new Map<string, string>();
    for (const line of lines) {
      if (line.user_id && !names.has(line.user_id)) {
        names.set(line.user_id, await resolveUserName(token, line.user_id));
      }
    }
    const transcript = huddleLinesToTranscript(lines, (id) => names.get(id) ?? id);
    if (!transcript.trim()) return null;
    return { transcript, speakers: [...names.values()] };
  }

  /**
   * Emit one terminal `huddle.transcript` event per transcript file attached to
   * a settled thread (root + replies). When a thread carries both a verbatim
   * transcript and the AI-notes summary canvas, the verbatim wins and the canvas
   * is dropped — we'd rather the curator segment the real dialogue than Slack's
   * lossy recap. A huddle canvas is itself upgraded to verbatim when its native
   * transcript is readable (`fetchNativeTranscript`). Files the bot can't
   * download (`fetchFileContent` → null) are skipped silently.
   */
  async function emitTranscriptsForThread(
    token: string,
    workspace: string,
    channel: SlackChannel,
    root: SlackMessage,
    messages: SlackMessage[],
  ): Promise<EventInput[]> {
    // Collect transcript-classified files across the whole thread, deduped by
    // file id (Slack can echo the same file on multiple share records).
    const found = new Map<string, ClassifiedTranscript>();
    for (const m of messages) {
      for (const f of m.files ?? []) {
        const classified = classifyTranscriptFile(f);
        if (classified && !found.has(f.id)) found.set(f.id, classified);
      }
    }
    if (found.size === 0) return [];

    const all = [...found.values()];
    const verbatim = all.filter((t) => t.fidelity === 'verbatim');
    const picks = verbatim.length > 0 ? verbatim : all;

    const events: EventInput[] = [];
    for (const pick of picks) {
      let { fidelity, format } = pick;
      let transcript: string;
      let speakers: string[] | undefined;
      const nativeId = format === 'canvas' ? pick.file.huddle_transcript_file_id : undefined;
      const native = nativeId ? await fetchNativeTranscript(token, nativeId) : null;
      if (native) {
        fidelity = 'verbatim';
        format = 'huddle_transcript';
        ({ transcript, speakers } = native);
      } else {
        const raw = await fetchFileContent(token, pick.file);
        if (raw === null) continue; // walled / inaccessible → skip cleanly
        transcript = format === 'vtt' ? vttToTranscript(raw) : canvasHtmlToText(raw);
      }
      const truncated = transcript.length > MAX_TRANSCRIPT_CHARS;
      if (truncated) transcript = transcript.slice(0, MAX_TRANSCRIPT_CHARS);
      if (!transcript.trim()) continue; // nothing usable extracted

      // Key the episode on the file id (not the thread root) so the same
      // huddle's transcript and any in-channel discussion stay distinct
      // memories, and a re-poll `INSERT OR IGNORE`s against the existing row.
      const episodeKey = `slack:huddle:${workspace}:${channel.id}:${pick.file.id}`;
      events.push({
        id: episodeKey + ':transcript',
        episodeKey,
        terminal: true,
        occurredAt: tsToIso(root.ts) ?? undefined,
        payload: JSON.stringify({
          kind: 'huddle.transcript',
          // 'verbatim' (`.vtt` or native huddle transcript) vs 'summary'
          // (AI-notes canvas).
          fidelity,
          format,
          workspace,
          channel_id: channel.id,
          channel_name: channel.name ?? null,
          title: pick.file.title ?? pick.file.name ?? null,
          thread_ts: root.ts,
          // Thread *participants* (who posted in the Slack thread), NOT the
          // huddle speakers — the latter appear inline in `transcript` as
          // `Speaker: …` turns. Kept as weak provenance signal for the curator.
          participants: collectParticipants(messages),
          // Who actually spoke, by display name — only known for a native
          // huddle transcript, where Slack attributes each utterance.
          ...(speakers ? { speakers } : {}),
          // The curator's primary source text — segmented into per-topic
          // memories exactly like a meeting transcript.
          transcript,
          truncated,
          started_at: tsToIso(root.ts),
        }),
      });
    }
    return events;
  }

  async function poll(
    ctx: PollContext<SlackCursor>,
  ): Promise<PollResult<SlackCursor>> {
    if (!ctx.credential) {
      throw new Error(
        'slack connector: missing credential — run `think serve creds add slack <pattern>` to store a bot token',
      );
    }
    const workspace = parsePattern(ctx.subscription.pattern);
    const token = ctx.credential;

    const events: EventInput[] = [];
    const cursorIn = ctx.cursor ?? {};
    const emitted = new Set<string>(cursorIn.emittedThreadKeys ?? []);

    const channels = await listBotChannels(token);
    for (const ch of channels) {
      if (ch.is_archived) continue;
      const history = await listChannelHistory(token, ch.id);
      for (const msg of history) {
        if (!isThreadRoot(msg)) continue;
        if (!hasClosingReaction(msg)) continue;
        const episodeKey = `slack:${workspace}:${ch.id}:${msg.ts}`;
        if (emitted.has(episodeKey)) continue;
        // Fetch the thread once, then feed both the closed-thread event and the
        // transcript scan. `conversations.replies` returns the root first then
        // replies in order; an empty array would be a Slack bug, so fall back
        // to the root we already hold.
        const { messages: thread, hasMore } = await listThreadReplies(token, ch.id, msg.ts);
        const threadMessages = thread.length > 0 ? thread : [msg];
        events.push(buildClosedThreadEvent(workspace, ch, msg, threadMessages, hasMore));
        events.push(...(await emitTranscriptsForThread(token, workspace, ch, msg, threadMessages)));
        emitted.add(episodeKey);
      }
    }

    // FIFO trim — keep the most recent N keys. Older keys age out and
    // rely on the events unique index as the dedup floor. Iteration
    // order on Set preserves insertion order in JS, so the head of the
    // array is the oldest entry.
    const allKeys = [...emitted];
    const trimmedKeys = allKeys.slice(Math.max(0, allKeys.length - memorySize));

    return {
      events,
      nextCursor: {
        emittedThreadKeys: trimmedKeys,
      },
    };
  }

  async function verifyCredential(credential: string): Promise<VerifyCredentialResult> {
    // Probe `auth.test` — cheapest authenticated endpoint, returns
    // workspace/team metadata. 200 + `ok: true` → good token; any other
    // shape → surface the error code.
    //
    // NOTE: This path uses `fetchImpl` directly (not `slackFetch`) so a 429
    // here falls into the generic catch below and surfaces as
    // `ok: false, detail: 'slack verify failed: ...'` rather than as a
    // typed `SlackRateLimitError`. Intentional — credential setup is not
    // the poll hot path, and operators triggering this manually will see
    // the underlying error in `detail`. Don't "fix" by routing through
    // `slackFetch` without also reshaping the return type.
    if (credential.length === 0) {
      return { ok: false, detail: 'slack requires a non-empty bot token' };
    }
    try {
      const res = await fetchImpl(`${baseUrl}/auth.test`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credential}`,
          Accept: 'application/json',
          'User-Agent': 'open-think-server',
        },
      });
      if (res.status === 401) return { ok: false, detail: 'slack 401: invalid token' };
      if (!res.ok) return { ok: false, detail: `slack ${res.status}` };
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (json.ok === true) return { ok: true };
      return { ok: false, detail: `slack auth.test: ${json.error ?? 'unknown_error'}` };
    } catch (err) {
      // Don't echo the credential. The route-layer audit guards this
      // already; defense-in-depth here too.
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, detail: `slack verify failed: ${message}` };
    }
  }

  return {
    kind: 'slack',
    poll,
    verifyCredential,
  };
}

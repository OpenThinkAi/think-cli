/**
 * Per-subscription ingest settings for `think serve` (think-cli#119):
 *
 *   - **event kinds** — which of a connector's terminal event kinds a
 *     subscription ingests. Only the GitHub connector has more than one
 *     filterable kind today, so the filter is GitHub-only.
 *   - **curation mode** — `full` (the default: 1..N paragraph memories per
 *     event) or `brief` (exactly one single-line memory with a word cap).
 *
 * Each setting resolves in the same order: the subscription's own stored
 * value, then the proxy-wide environment default (GitHub subscriptions only),
 * then the built-in default. The stored value is NULL when unset, so an
 * existing subscription keeps today's behaviour until someone changes it.
 *
 * Shared by the proxy (route validation, scheduler, curator) and the CLI
 * (`think subscribe add` / `set` check input before sending). The proxy is
 * the authority; the CLI checks only so a typo is reported with the valid
 * values instead of a bare 400.
 */

/** Terminal event kinds the GitHub connector emits, as stamped on `payload.kind`. */
export const GITHUB_EVENT_KINDS = [
  'pull_request.merged',
  'pull_request.closed_unmerged',
  'issue.closed',
  'release.published',
] as const;

export type GitHubEventKind = (typeof GITHUB_EVENT_KINDS)[number];

export const CURATION_MODES = ['full', 'brief'] as const;
export type CurationMode = (typeof CURATION_MODES)[number];

/** Word cap for a brief memory when neither the subscription nor the env sets one. */
export const DEFAULT_BRIEF_MAX_WORDS = 30;
export const MIN_BRIEF_MAX_WORDS = 5;
export const MAX_BRIEF_MAX_WORDS = 200;

export const ENV_GITHUB_EVENT_KINDS = 'THINK_GITHUB_EVENT_KINDS';
export const ENV_GITHUB_CURATION = 'THINK_GITHUB_CURATION';
export const ENV_GITHUB_CURATION_MAX_WORDS = 'THINK_GITHUB_CURATION_MAX_WORDS';

/** Thrown for a setting value that is not acceptable; the message is safe to show. */
export class SubscriptionSettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubscriptionSettingError';
  }
}

function isGitHubEventKind(value: string): value is GitHubEventKind {
  return (GITHUB_EVENT_KINDS as readonly string[]).includes(value);
}

/**
 * Validate a list of GitHub event kinds. Trims, drops duplicates (keeping
 * first-seen order) and rejects an empty list or any unknown name, naming
 * the offenders and the valid kinds.
 */
export function normalizeGitHubEventKinds(kinds: readonly string[]): GitHubEventKind[] {
  const out: GitHubEventKind[] = [];
  const unknown: string[] = [];
  for (const raw of kinds) {
    const kind = typeof raw === 'string' ? raw.trim() : '';
    if (kind.length === 0) continue;
    if (!isGitHubEventKind(kind)) {
      // Cap what is echoed back: this string comes from a request body or an
      // env var and ends up in an error message / log line.
      unknown.push(kind.slice(0, 64));
      continue;
    }
    if (!out.includes(kind)) out.push(kind);
  }
  if (unknown.length > 0) {
    throw new SubscriptionSettingError(
      `unknown GitHub event kind${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')} (valid kinds: ${GITHUB_EVENT_KINDS.join(', ')})`,
    );
  }
  if (out.length === 0) {
    throw new SubscriptionSettingError(
      `no event kinds given (valid kinds: ${GITHUB_EVENT_KINDS.join(', ')})`,
    );
  }
  return out;
}

/**
 * Validate an event-kind list for a subscription of connector `connectorKind`.
 * `null` (clear the filter) is valid for any connector. A list is only valid
 * for `github`, the one connector with filterable kinds. Throws
 * `SubscriptionSettingError` otherwise. Used by both write paths: the HTTP
 * route and the host-side `think serve` admin commands.
 */
export function normalizeEventKindsForConnector(
  connectorKind: string,
  kinds: readonly string[] | null,
): GitHubEventKind[] | null {
  if (kinds === null) return null;
  if (connectorKind !== 'github') {
    throw new SubscriptionSettingError(
      `event kinds can only be set on a github subscription (this one is ${connectorKind.slice(0, 64)})`,
    );
  }
  return normalizeGitHubEventKinds(kinds);
}

/** Parse a comma-separated kinds list (`--kinds`, `THINK_GITHUB_EVENT_KINDS`). */
export function parseGitHubEventKindsList(raw: string): GitHubEventKind[] {
  return normalizeGitHubEventKinds(raw.split(','));
}

export function parseCurationMode(raw: string): CurationMode {
  const value = raw.trim().toLowerCase();
  if ((CURATION_MODES as readonly string[]).includes(value)) return value as CurationMode;
  throw new SubscriptionSettingError(
    `unknown curation mode: ${raw.trim().slice(0, 64)} (valid modes: ${CURATION_MODES.join(', ')})`,
  );
}

export function parseBriefMaxWords(raw: string | number): number {
  const n = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isInteger(n) || n < MIN_BRIEF_MAX_WORDS || n > MAX_BRIEF_MAX_WORDS) {
    throw new SubscriptionSettingError(
      `max words must be an integer from ${MIN_BRIEF_MAX_WORDS} to ${MAX_BRIEF_MAX_WORDS} (got ${String(raw).slice(0, 32)})`,
    );
  }
  return n;
}

/** Proxy-wide defaults for GitHub subscriptions, read from the environment. */
export interface GitHubEnvDefaults {
  /** `undefined` when `THINK_GITHUB_EVENT_KINDS` is unset or empty. */
  eventKinds: GitHubEventKind[] | undefined;
  /** `undefined` when `THINK_GITHUB_CURATION` is unset or empty. */
  curation: CurationMode | undefined;
  /** `undefined` when `THINK_GITHUB_CURATION_MAX_WORDS` is unset or empty. */
  maxWords: number | undefined;
}

/**
 * Read and validate the three GitHub env defaults. An unset or empty variable
 * yields `undefined`. A set but invalid value THROWS, naming the variable:
 * `think serve` calls this while it builds the connector registry, so a typo
 * stops the proxy at boot instead of silently ingesting every kind (or none).
 */
export function readGitHubEnvDefaults(env: NodeJS.ProcessEnv = process.env): GitHubEnvDefaults {
  const read = <T>(name: string, parse: (raw: string) => T): T | undefined => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return undefined;
    try {
      return parse(raw);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new SubscriptionSettingError(`${name}: ${message}`);
    }
  };
  return {
    eventKinds: read(ENV_GITHUB_EVENT_KINDS, parseGitHubEventKindsList),
    curation: read(ENV_GITHUB_CURATION, parseCurationMode),
    maxWords: read(ENV_GITHUB_CURATION_MAX_WORDS, parseBriefMaxWords),
  };
}

/** A subscription's stored settings, as the columns hold them (NULL = unset). */
export interface StoredSubscriptionSettings {
  /** JSON string array, or null. */
  event_kinds: string | null;
  curation: string | null;
  curation_max_words: number | null;
}

/**
 * Decode the stored `event_kinds` JSON. NULL, unparseable JSON, a non-array,
 * or a list with no known kind all yield `null` ("not set"), so a corrupted
 * value falls back to the env/default rather than filtering everything out.
 */
export function decodeStoredEventKinds(raw: string | null | undefined): GitHubEventKind[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const kinds = parsed.filter((v): v is GitHubEventKind => typeof v === 'string' && isGitHubEventKind(v));
    return kinds.length > 0 ? kinds : null;
  } catch {
    return null;
  }
}

function decodeStoredCuration(raw: string | null | undefined): CurationMode | null {
  return raw === 'full' || raw === 'brief' ? raw : null;
}

function decodeStoredMaxWords(raw: number | null | undefined): number | null {
  return typeof raw === 'number' &&
    Number.isInteger(raw) &&
    raw >= MIN_BRIEF_MAX_WORDS &&
    raw <= MAX_BRIEF_MAX_WORDS
    ? raw
    : null;
}

/**
 * The GitHub event kinds a subscription ingests: its own list, else the env
 * default, else every kind.
 */
export function resolveGitHubEventKinds(
  stored: readonly string[] | null | undefined,
  envDefault: readonly GitHubEventKind[] | undefined,
): Set<string> {
  if (stored && stored.length > 0) return new Set(stored);
  if (envDefault && envDefault.length > 0) return new Set(envDefault);
  return new Set(GITHUB_EVENT_KINDS);
}

export interface ResolvedCuration {
  mode: CurationMode;
  /** Word cap applied in brief mode. Always set; ignored in full mode. */
  maxWords: number;
}

/**
 * The curation mode and word cap for one subscription. The env defaults apply
 * to GitHub subscriptions only (they are `THINK_GITHUB_*`); every other
 * connector kind resolves from its stored value straight to the built-in
 * default.
 */
export function resolveCuration(
  connectorKind: string | null,
  stored: Pick<StoredSubscriptionSettings, 'curation' | 'curation_max_words'> | null | undefined,
  envDefaults: Pick<GitHubEnvDefaults, 'curation' | 'maxWords'> | undefined,
): ResolvedCuration {
  const env = connectorKind === 'github' ? envDefaults : undefined;
  return {
    mode: decodeStoredCuration(stored?.curation) ?? env?.curation ?? 'full',
    maxWords: decodeStoredMaxWords(stored?.curation_max_words) ?? env?.maxWords ?? DEFAULT_BRIEF_MAX_WORDS,
  };
}

/**
 * Collapse `text` to one line and cut it to at most `maxWords` words. The
 * word cap is enforced here, in code, because a prompt instruction is a
 * request and not a guarantee. A cut memory ends in an ellipsis so a reader
 * can tell it was shortened.
 */
export function clampToSingleLine(text: string, maxWords: number): string {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  if (words.length <= maxWords) return words.join(' ');
  return `${words.slice(0, maxWords).join(' ')}…`;
}

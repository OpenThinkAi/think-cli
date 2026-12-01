/**
 * Team settings (think-cli#123): a small settings document carried in the
 * cortex and applied on each machine that has chosen to trust it.
 *
 * THREAT MODEL — read before changing anything here.
 *
 * The document is written by whoever can write to the cortex's storage (the
 * git remote, or the shared folder of an fs-backed cortex). There is no
 * "team owner" beyond that write access, and a compromised peer has it too.
 * Everything in this module therefore treats the document as untrusted input
 * and bounds what it can do:
 *
 *  - **Opt-in per machine.** Nothing is applied until this machine's user runs
 *    `think team trust` for that cortex (`cortex.team.trusted` in local
 *    config). Trust covers the settings below, not the addendum.
 *  - **Allow-list schema.** Only the keys in `parseTeamDocument` are read.
 *    Unknown keys are ignored and reported. A key that could carry a
 *    credential, an endpoint, a command or a path, or that touches consent,
 *    rejects the whole document. A document-chosen endpoint could send every
 *    memory to a server of the writer's choosing, so the document may only
 *    SELECT among providers this machine already defines (by kind and model);
 *    it can never define one.
 *  - **Local wins, key for key.** A team value is a default: the same key set
 *    in local config overrides it.
 *  - **Consent stays local.** The document cannot grant LLM consent, and a
 *    team default that would route an operation to an off-machine provider is
 *    not applied on a machine that has not consented.
 *  - **The addendum is pinned by hash.** Its text reaches CLAUDE.md /
 *    AGENTS.md only after this machine's user accepts that exact text; a
 *    changed addendum waits for a new acceptance (see `team-addendum.ts`).
 *  - **The minimum version only warns.**
 *
 * Applying is a snapshot: `applyTeamSettings` (run by `think update`, daemon
 * start, `think team apply` and `think doctor --fix`) validates the document
 * and stores the accepted settings in `team-state.json` under the think home.
 * Readers (`appliedTeamSettings`, the LLM router) use that snapshot, so the
 * effective settings change only at those moments.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveBackfillConfig,
  resolveSupersedesMode,
  STARTUP_BACKFILL_MODES,
  SUPERSEDES_MODES,
  type StartupBackfillMode,
  type SupersedesMode,
} from './compaction-config.js';
import { getConfig, saveConfig, type LlmConfig } from './config.js';
import { readFileFromBranch } from './git.js';
import { hasLlmConsent } from './llm-consent.js';
import { ALL_OPERATIONS, resolveRegistry, type ResolvedProvider } from './llm/router.js';
import { getThinkDir, sanitizeName } from './paths.js';
import { comparePrecedence, parseVersion } from './semver-compare.js';
import { readPackageVersion } from './version.js';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/** File name of the document inside the cortex's own directory. */
export const TEAM_DOCUMENT_FILE = 'team.json';
export const TEAM_DOCUMENT_VERSION = 1;
/** Hard cap on the document's size; anything larger is not parsed. */
export const MAX_TEAM_DOCUMENT_BYTES = 32 * 1024;
/** Hard cap on the addendum's length, in characters. */
export const MAX_ADDENDUM_CHARS = 4_000;
const MAX_MODEL_CHARS = 128;


/** Picks one of THIS machine's providers. Never carries an endpoint or a key. */
export interface TeamProviderSelector {
  kind: 'openai' | 'anthropic';
  /** Model id the local provider must serve. Optional when the kind is unambiguous locally. */
  model?: string;
}

export interface TeamLlmSettings {
  default?: TeamProviderSelector;
  operations?: Record<string, TeamProviderSelector>;
  fallback?: 'skip' | TeamProviderSelector;
}

/** The settings a valid document can carry. Everything else is ignored. */
export interface TeamSettings {
  minimumThinkVersion?: string;
  llm?: TeamLlmSettings;
  compaction?: { startupBackfill?: StartupBackfillMode; supersedes?: SupersedesMode };
  /** Agent guidance for the managed block. Applied only after per-machine acceptance. */
  addendum?: string;
}

export interface TeamDocumentParse {
  /** False when the document must not be applied at all. */
  ok: boolean;
  settings: TeamSettings;
  /** Why the document was refused (`ok: false`). */
  errors: string[];
  /** Keys that were present but are not part of the schema; ignored. */
  ignored: string[];
}

/**
 * Key names that reject the whole document, compared with case, `_` and `-`
 * removed. Unknown keys are merely ignored; these are refused because their
 * presence means the document is trying to carry something it must never
 * carry, and a silently-ignored attempt is harder to notice than a refusal.
 */
const FORBIDDEN_KEYS = new Set([
  'endpoint', 'endpoints', 'baseurl', 'url', 'host', 'proxy', 'proxyurl',
  'apikey', 'apikeyenv', 'key', 'token', 'secret', 'password', 'credential', 'credentials',
  'authorization', 'auth', 'headers', 'header',
  'command', 'cmd', 'exec', 'script', 'shell', 'path', 'file', 'env',
  'providers', 'provider',
  'llmconsent', 'consent', 'offmachine',
]);

/**
 * A key name or value taken from the document, made safe to print. The
 * document is untrusted, and these strings reach the terminal, `think doctor`
 * output and the daemon log: control characters (an ESC sequence can rewrite
 * what the terminal shows), bidi overrides and zero-width characters are
 * replaced before the string is cut to length.
 */
export function safeLabel(text: string, max = 120): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '?')
    .slice(0, max);
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Collect every forbidden key anywhere in the document, with its path. */
function findForbiddenKeys(value: unknown, at: string, out: string[], depth = 0): void {
  if (depth > 8) return;
  if (Array.isArray(value)) {
    value.forEach((item, i) => findForbiddenKeys(item, `${at}[${i}]`, out, depth + 1));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const here = at ? `${at}.${key}` : key;
    if (FORBIDDEN_KEYS.has(normalizeKey(key))) out.push(safeLabel(here));
    findForbiddenKeys(child, here, out, depth + 1);
  }
}

function parseSelector(
  value: unknown,
  at: string,
  errors: string[],
  ignored: string[],
): TeamProviderSelector | undefined {
  if (!isPlainObject(value)) {
    errors.push(`${at} must be an object like {"kind": "anthropic", "model": "..."}`);
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== 'kind' && key !== 'model') ignored.push(safeLabel(`${at}.${key}`));
  }
  const kind = value['kind'];
  if (kind !== 'openai' && kind !== 'anthropic') {
    errors.push(`${at}.kind must be "openai" or "anthropic"`);
    return undefined;
  }
  const model = value['model'];
  if (model === undefined) return { kind };
  if (typeof model !== 'string' || model.length === 0 || model.length > MAX_MODEL_CHARS || !/^[A-Za-z0-9._:/@+-]+$/.test(model)) {
    errors.push(`${at}.model must be a model id of at most ${MAX_MODEL_CHARS} characters (letters, digits and . _ : / @ + -)`);
    return undefined;
  }
  return { kind, model };
}

/** Line endings normalised and outer blank lines trimmed; the hashed form. */
function normalizeAddendum(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

/** SHA-256 of the normalised addendum text, hex. The acceptance pin. */
export function addendumHash(text: string): string {
  return createHash('sha256').update(normalizeAddendum(text), 'utf8').digest('hex');
}

function parseAddendum(value: unknown, errors: string[]): string | undefined {
  if (typeof value !== 'string') {
    errors.push('addendum must be a string of Markdown');
    return undefined;
  }
  const text = normalizeAddendum(value);
  if (text.length === 0) return undefined;
  if (text.length > MAX_ADDENDUM_CHARS) {
    errors.push(`addendum is ${text.length} characters; the limit is ${MAX_ADDENDUM_CHARS}`);
    return undefined;
  }
  // An HTML comment could close think's markers early or imitate them, and a
  // control character has no business in agent guidance.
  if (text.includes('<!--') || text.includes('-->')) {
    errors.push('addendum must not contain HTML comments (<!-- or -->)');
    return undefined;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/.test(text)) {
    errors.push('addendum must not contain control or invisible direction characters');
    return undefined;
  }
  return text;
}

/**
 * Validate a team document. Never throws. `ok: false` means nothing from the
 * document may be applied; `ignored` lists keys that were skipped.
 */
export function parseTeamDocument(raw: string): TeamDocumentParse {
  const fail = (message: string): TeamDocumentParse => ({ ok: false, settings: {}, errors: [message], ignored: [] });

  if (Buffer.byteLength(raw, 'utf8') > MAX_TEAM_DOCUMENT_BYTES) {
    return fail(`the document is larger than ${MAX_TEAM_DOCUMENT_BYTES} bytes`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return fail('the document is not valid JSON');
  }
  if (!isPlainObject(doc)) return fail('the document must be a JSON object');

  if (doc['version'] !== TEAM_DOCUMENT_VERSION) {
    return fail(
      `"version" must be ${TEAM_DOCUMENT_VERSION} (got ${safeLabel(JSON.stringify(doc['version'] ?? null) ?? 'null', 40)}); ` +
        'a newer version needs a newer think',
    );
  }

  const forbidden: string[] = [];
  findForbiddenKeys(doc, '', forbidden);
  if (forbidden.length > 0) {
    return fail(
      `the document contains ${forbidden.length === 1 ? 'a key' : 'keys'} a team document may never carry ` +
        `(credentials, endpoints, commands, paths, consent): ${forbidden.slice(0, 8).join(', ')}`,
    );
  }

  const errors: string[] = [];
  const ignored: string[] = [];
  const settings: TeamSettings = {};

  for (const [key, value] of Object.entries(doc)) {
    switch (key) {
      case 'version':
        break;
      case 'minimumThinkVersion': {
        if (typeof value !== 'string' || parseVersion(value) === null) {
          errors.push('minimumThinkVersion must be a version like "3.5.0"');
        } else {
          settings.minimumThinkVersion = value.trim();
        }
        break;
      }
      case 'llm': {
        if (!isPlainObject(value)) {
          errors.push('llm must be an object');
          break;
        }
        const llm: TeamLlmSettings = {};
        for (const [llmKey, llmValue] of Object.entries(value)) {
          if (llmKey === 'default') {
            llm.default = parseSelector(llmValue, 'llm.default', errors, ignored);
          } else if (llmKey === 'fallback') {
            llm.fallback = llmValue === 'skip' ? 'skip' : parseSelector(llmValue, 'llm.fallback', errors, ignored);
          } else if (llmKey === 'operations') {
            if (!isPlainObject(llmValue)) {
              errors.push('llm.operations must be an object keyed by operation name');
              continue;
            }
            const known = new Set<string>(ALL_OPERATIONS);
            const operations: Record<string, TeamProviderSelector> = {};
            for (const [op, selector] of Object.entries(llmValue)) {
              if (!known.has(op)) {
                ignored.push(safeLabel(`llm.operations.${op}`));
                continue;
              }
              const parsed = parseSelector(selector, `llm.operations.${op}`, errors, ignored);
              if (parsed) operations[op] = parsed;
            }
            if (Object.keys(operations).length > 0) llm.operations = operations;
          } else {
            ignored.push(safeLabel(`llm.${llmKey}`));
          }
        }
        if (llm.default || llm.operations || llm.fallback) settings.llm = llm;
        break;
      }
      case 'compaction': {
        if (!isPlainObject(value)) {
          errors.push('compaction must be an object');
          break;
        }
        for (const [compactionKey, compactionValue] of Object.entries(value)) {
          if (compactionKey === 'startupBackfill') {
            if (!(STARTUP_BACKFILL_MODES as readonly unknown[]).includes(compactionValue)) {
              errors.push(`compaction.startupBackfill must be one of: ${STARTUP_BACKFILL_MODES.join(', ')}`);
            } else {
              settings.compaction = { ...settings.compaction, startupBackfill: compactionValue as StartupBackfillMode };
            }
          } else if (compactionKey === 'supersedes') {
            if (!(SUPERSEDES_MODES as readonly unknown[]).includes(compactionValue)) {
              errors.push(`compaction.supersedes must be one of: ${SUPERSEDES_MODES.join(', ')}`);
            } else {
              settings.compaction = { ...settings.compaction, supersedes: compactionValue as SupersedesMode };
            }
          } else {
            ignored.push(safeLabel(`compaction.${compactionKey}`));
          }
        }
        break;
      }
      case 'addendum': {
        const addendum = parseAddendum(value, errors);
        if (addendum !== undefined) settings.addendum = addendum;
        break;
      }
      default:
        ignored.push(safeLabel(key));
    }
  }

  // One bad value refuses the document: a half-applied document would leave
  // each machine guessing which half the team meant.
  if (errors.length > 0) return { ok: false, settings: {}, errors, ignored };
  return { ok: true, settings, errors: [], ignored };
}

/** A starter document for `think team init`. */
export function starterTeamDocument(): string {
  return (
    JSON.stringify(
      {
        version: TEAM_DOCUMENT_VERSION,
        minimumThinkVersion: readPackageVersion(),
        llm: {
          operations: {
            // An on-device model, matching the docs and the privacy default:
            // a starter that moved content off machines would be a bad one to
            // publish unread. Replace the model id with the one your machines serve.
            compaction: { kind: 'openai', model: 'qwen3' },
            supersession: { kind: 'openai', model: 'qwen3' },
          },
          fallback: 'skip',
        },
        compaction: { startupBackfill: 'own' },
        addendum: '',
      },
      null,
      2,
    ) + '\n'
  );
}

// ---------------------------------------------------------------------------
// Where the document lives
// ---------------------------------------------------------------------------

export type TeamDocumentSource = 'git' | 'fs';

export type TeamDocumentRead =
  | { found: true; raw: string; source: TeamDocumentSource; location: string }
  | { found: false; source: TeamDocumentSource | null; location: string | null; reason?: string };

/**
 * Read the cortex's team document from wherever the configured backend keeps
 * it. No network: the git backend reads the remote-tracking ref as last
 * fetched (the daemon's pull loop keeps it current; `think team apply`
 * fetches first).
 *
 *  - git: `<cortex>/team.json` on the cortex's branch, as of `origin/<cortex>`.
 *  - fs:  `<cortex.fs.path>/<cortex>/team.json`.
 *  - hub: not carried. The hub protocol moves memory lines only.
 */
export function readTeamDocument(cortex: string): TeamDocumentRead {
  let config;
  try {
    config = getConfig();
  } catch {
    return { found: false, source: null, location: null, reason: 'could not read local config' };
  }

  // Same priority as sync/registry.ts: fs, then repo, then hub.
  const fsRoot = config.cortex?.fs?.path;
  if (fsRoot) {
    const location = path.join(fsRoot, sanitizeName(cortex), TEAM_DOCUMENT_FILE);
    try {
      // lstat, and O_NOFOLLOW on the open: the shared folder is writable by
      // every peer, and a symlink named team.json would otherwise have think
      // read whatever file it points at on THIS machine.
      const stat = fs.lstatSync(location);
      if (!stat.isFile()) {
        return {
          found: false,
          source: 'fs',
          location,
          reason: stat.isSymbolicLink() ? 'team.json is a symbolic link, which is refused' : 'team.json is not a regular file',
        };
      }
      // Read one byte past the cap at most: enough for the parser to refuse
      // an oversized file without loading whatever was dropped in the folder.
      const fd = fs.openSync(location, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const buffer = Buffer.alloc(MAX_TEAM_DOCUMENT_BYTES + 1);
        const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
        return { found: true, raw: buffer.subarray(0, bytes).toString('utf-8'), source: 'fs', location };
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return { found: false, source: 'fs', location };
    }
  }

  if (config.cortex?.repo) {
    const location = `origin/${cortex}:${cortex}/${TEAM_DOCUMENT_FILE}`;
    let raw: string | null = null;
    try {
      raw = readFileFromBranch(cortex, `${cortex}/${TEAM_DOCUMENT_FILE}`);
    } catch {
      raw = null;
    }
    return raw === null ? { found: false, source: 'git', location } : { found: true, raw, source: 'git', location };
  }

  if (config.cortex?.hub?.url) {
    return {
      found: false,
      source: null,
      location: null,
      reason: 'the hub backend does not carry team settings (git and fs backends do)',
    };
  }
  return { found: false, source: null, location: null, reason: 'no sync backend is configured' };
}

// ---------------------------------------------------------------------------
// Local state: trust (config) and the applied snapshot (think home)
// ---------------------------------------------------------------------------

export interface AppliedSnapshot {
  /** SHA-256 of the raw document this snapshot was taken from. */
  documentHash: string;
  appliedAt: string;
  /** The accepted settings, WITHOUT the addendum text (that lives under `addendum`). */
  settings: Omit<TeamSettings, 'addendum'>;
}

export interface AcceptedAddendum {
  hash: string;
  text: string;
  acceptedAt: string;
}

/** Who is being told about a document this machine has not trusted. */
export type NoticeChannel = 'update' | 'daemon';

export interface CortexTeamState {
  applied?: AppliedSnapshot;
  addendum?: AcceptedAddendum;
  /**
   * For a document this machine has NOT trusted: the hash of the document
   * each channel last mentioned, so `think update` and the daemon log say it
   * once per document and not on every run.
   */
  noticed?: Partial<Record<NoticeChannel, string>>;
}

interface TeamStateFile {
  version: 1;
  cortexes: Record<string, CortexTeamState>;
}

export function teamStatePath(): string {
  return path.join(getThinkDir(), 'team-state.json');
}

function readStateFile(): TeamStateFile {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(teamStatePath(), 'utf-8'));
    if (isPlainObject(parsed) && isPlainObject(parsed['cortexes'])) {
      return { version: 1, cortexes: parsed['cortexes'] as Record<string, CortexTeamState> };
    }
  } catch {
    // Missing or corrupt: same as nothing applied.
  }
  return { version: 1, cortexes: {} };
}

function writeStateFile(state: TeamStateFile): void {
  const target = teamStatePath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmp, target);
}

export function readCortexTeamState(cortex: string): CortexTeamState {
  return readStateFile().cortexes[cortex] ?? {};
}

function writeCortexTeamState(cortex: string, next: CortexTeamState): void {
  const state = readStateFile();
  if (next.applied === undefined && next.addendum === undefined && next.noticed === undefined) {
    delete state.cortexes[cortex];
  } else {
    state.cortexes[cortex] = next;
  }
  writeStateFile(state);
}

/** Has this machine's user trusted team settings for `cortex`? */
export function isTeamTrusted(cortex: string): boolean {
  try {
    const trusted = getConfig().cortex?.team?.trusted;
    return Array.isArray(trusted) && trusted.includes(cortex);
  } catch {
    return false;
  }
}

/** Has this machine's user said no to team settings for `cortex`? */
export function isTeamDeclined(cortex: string): boolean {
  try {
    const declined = getConfig().cortex?.team?.declined;
    return Array.isArray(declined) && declined.includes(cortex);
  } catch {
    return false;
  }
}

function setTeamList(cortex: string, list: 'trusted' | 'declined', member: boolean): boolean {
  const config = getConfig();
  if (!config.cortex) return false;
  const other = list === 'trusted' ? 'declined' : 'trusted';
  const current = config.cortex.team?.[list] ?? [];
  const otherCurrent = config.cortex.team?.[other] ?? [];
  const has = current.includes(cortex);
  // Trusting clears a decline and declining clears trust: a cortex is in at
  // most one of the two lists.
  const clearOther = member && otherCurrent.includes(cortex);
  if (has === member && !clearOther) return false;
  config.cortex.team = {
    ...config.cortex.team,
    [list]: member ? (has ? current : [...current, cortex]) : current.filter((name) => name !== cortex),
    ...(clearOther ? { [other]: otherCurrent.filter((name) => name !== cortex) } : {}),
  };
  saveConfig(config);
  return true;
}

/** Record or withdraw trust in local config. Trusting clears a decline. Returns whether anything changed. */
export function setTeamTrusted(cortex: string, trusted: boolean): boolean {
  return setTeamList(cortex, 'trusted', trusted);
}

/**
 * Record or withdraw "do not apply, and stop telling me" in local config.
 * Declining withdraws trust. The document as it stands is marked as already
 * mentioned on every channel, so nothing more is said until it changes.
 */
export function setTeamDeclined(cortex: string, declined: boolean): boolean {
  const changed = setTeamList(cortex, 'declined', declined);
  if (declined) {
    const read = readTeamDocument(cortex);
    const hash = read.found ? documentHash(read.raw) : undefined;
    writeCortexTeamState(cortex, hash ? { noticed: { update: hash, daemon: hash } } : {});
  }
  return changed;
}

export function activeCortexName(): string | null {
  try {
    return getConfig().cortex?.active ?? null;
  } catch {
    return null;
  }
}

function documentHash(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Effective settings
// ---------------------------------------------------------------------------

/**
 * The team settings in force on this machine: the applied snapshot of the
 * ACTIVE cortex, and only while that cortex is still trusted (so
 * `think team untrust` takes effect at once, not at the next apply). Null when
 * nothing applies. Never throws.
 */
export function appliedTeamSettings(): { cortex: string; settings: Omit<TeamSettings, 'addendum'> } | null {
  try {
    const cortex = activeCortexName();
    if (!cortex || !isTeamTrusted(cortex)) return null;
    const applied = readCortexTeamState(cortex).applied;
    return applied ? { cortex, settings: applied.settings } : null;
  } catch {
    return null;
  }
}

export type SettingSource = 'team' | 'local' | 'not-applied';

/** One line of "where does this setting come from". */
export interface SettingRow {
  /** Config-style key, e.g. `cortex.llm.operations.compaction`. */
  key: string;
  /** What the team document asks for, in words. */
  teamValue: string;
  /** What is in force for this key on this machine. */
  effective: string;
  source: SettingSource;
  /** Why a team value is not in force (`source: 'not-applied'`). */
  reason?: string;
}

function describeSelector(selector: TeamProviderSelector): string {
  return selector.model ? `${selector.kind}/${selector.model}` : selector.kind;
}

/** Map a selector onto one of this machine's own providers, or say why not. */
function matchSelector(
  selector: TeamProviderSelector,
  registry: Map<string, ResolvedProvider>,
  consent: boolean,
): { provider: ResolvedProvider } | { reason: string } {
  const candidates = [...registry.values()]
    .filter((p) => p.kind === selector.kind && (selector.model === undefined || p.model === selector.model))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (candidates.length === 0) {
    return {
      reason:
        `no provider in this machine's cortex.llm.providers is ${describeSelector(selector)}; ` +
        'define one locally (the team document cannot)',
    };
  }
  if (selector.model === undefined && candidates.length > 1) {
    return {
      reason: `${candidates.length} local providers are ${selector.kind} and the team document names no model`,
    };
  }
  const provider = candidates[0];
  if (provider.offMachine && !consent) {
    return {
      reason:
        `provider "${provider.name}" sends content off this machine and this machine has not granted LLM consent ` +
        '(THINK_LLM_CONSENT=1 or cortex.llmConsent)',
    };
  }
  return { provider };
}

/**
 * Lay the team's LLM defaults under the local `cortex.llm`. Pure.
 *
 * Precedence is key for key: local `default` beats the team's `default`,
 * local `operations.<op>` beats the team's `operations.<op>`, local `fallback`
 * beats the team's. A team `operations.<op>` does apply over a local `default`
 * (it is the more specific key); pin an operation locally to keep it.
 *
 * The provider registry is never touched: a selector resolves to the NAME of a
 * provider this machine already defines, with that machine's own endpoint, key
 * and `offMachine` flag. No registry means nothing is applied.
 */
export function resolveEffectiveLlm(
  local: LlmConfig | undefined,
  team: TeamLlmSettings | undefined,
  consent: boolean,
): { llm: LlmConfig | undefined; rows: SettingRow[] } {
  if (!team) return { llm: local, rows: [] };
  const registry = resolveRegistry(local);
  const rows: SettingRow[] = [];
  const next: LlmConfig = { ...local, operations: { ...local?.operations } };

  const consider = (
    key: string,
    selector: TeamProviderSelector,
    localValue: string | undefined,
    set: (name: string) => void,
  ): void => {
    const teamValue = describeSelector(selector);
    if (localValue !== undefined && localValue.length > 0) {
      rows.push({ key, teamValue, effective: localValue, source: 'local' });
      return;
    }
    const match = matchSelector(selector, registry, consent);
    if ('reason' in match) {
      rows.push({ key, teamValue, effective: '(unchanged)', source: 'not-applied', reason: match.reason });
      return;
    }
    set(match.provider.name);
    rows.push({ key, teamValue, effective: match.provider.name, source: 'team' });
  };

  if (team.default) {
    consider('cortex.llm.default', team.default, local?.default, (name) => {
      next.default = name;
    });
  }
  for (const [op, selector] of Object.entries(team.operations ?? {})) {
    consider(`cortex.llm.operations.${op}`, selector, local?.operations?.[op], (name) => {
      next.operations = { ...next.operations, [op]: name };
    });
  }
  if (team.fallback !== undefined) {
    const key = 'cortex.llm.fallback';
    if (local?.fallback !== undefined && local.fallback.length > 0) {
      rows.push({
        key,
        teamValue: team.fallback === 'skip' ? 'skip' : describeSelector(team.fallback),
        effective: local.fallback,
        source: 'local',
      });
    } else if (team.fallback === 'skip') {
      next.fallback = 'skip';
      rows.push({ key, teamValue: 'skip', effective: 'skip', source: 'team' });
    } else {
      consider(key, team.fallback, undefined, (name) => {
        next.fallback = name;
      });
    }
  }

  if (next.operations && Object.keys(next.operations).length === 0) delete next.operations;
  // Without a local registry there is nothing a selector could have matched,
  // so hand back the local value untouched rather than an empty object that
  // would read as "registry mode".
  return { llm: registry.size === 0 ? local : next, rows };
}

/**
 * `cortex.llm` as the router should see it: local config with the applied
 * team defaults underneath. The single call site for LLM routing.
 */
export function effectiveLlmConfig(local: LlmConfig | undefined): LlmConfig | undefined {
  const applied = appliedTeamSettings();
  if (!applied?.settings.llm) return local;
  return resolveEffectiveLlm(local, applied.settings.llm, hasLlmConsent()).llm;
}

/** Every team-set key with its effective value and source, for doctor and `think team show`. */
export function describeEffectiveSettings(settings: Omit<TeamSettings, 'addendum'>): SettingRow[] {
  const rows: SettingRow[] = [];
  let config;
  try {
    config = getConfig();
  } catch {
    config = undefined;
  }
  rows.push(...resolveEffectiveLlm(config?.cortex?.llm, settings.llm, hasLlmConsent()).rows);

  const teamBackfill = settings.compaction?.startupBackfill;
  if (teamBackfill !== undefined) {
    // The one definition of this precedence is `resolveBackfillConfig`: a
    // local value wins, and an invalid local value means off, not the team's.
    const localSet = config?.compaction?.startupBackfill !== undefined;
    rows.push({
      key: 'compaction.startupBackfill',
      teamValue: teamBackfill,
      effective: resolveBackfillConfig(config?.compaction, teamBackfill).mode,
      source: localSet ? 'local' : 'team',
    });
  }
  const teamSupersedes = settings.compaction?.supersedes;
  if (teamSupersedes !== undefined) {
    rows.push({
      key: 'compaction.supersedes',
      teamValue: teamSupersedes,
      effective: resolveSupersedesMode(config?.compaction, teamSupersedes).mode,
      source: config?.compaction?.supersedes !== undefined ? 'local' : 'team',
    });
  }
  return rows;
}

/**
 * A sentence saying the installed think is older than the team's minimum, or
 * null. It states the fact only; callers that want to add "run `think update`"
 * do so themselves, since `think doctor` joins several findings into one line.
 */
export function minimumVersionWarning(
  minimum: string | undefined,
  installed: string = readPackageVersion(),
): string | null {
  if (!minimum) return null;
  const want = parseVersion(minimum);
  const have = parseVersion(installed);
  if (!want || !have) return null;
  if (comparePrecedence(have, want) >= 0) return null;
  return `This machine runs think ${installed}; the team's minimum is ${minimum}.`;
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

export type ApplyStatus =
  | 'no-cortex'
  | 'no-document'
  | 'untrusted'
  | 'declined'
  | 'invalid'
  | 'applied'
  | 'unchanged';

export interface AddendumStatus {
  /** `none`: the document has no addendum. `accepted`: its text is the accepted one. `pending`: it differs from what was accepted (or nothing was). */
  state: 'none' | 'accepted' | 'pending';
  /** Hash of the document's addendum, when it has one. */
  documentHash?: string;
  /** Hash of the text accepted on this machine, when any. */
  acceptedHash?: string;
}

export interface ApplyReport {
  status: ApplyStatus;
  cortex: string | null;
  /** Where the document was read from, when known. */
  location: string | null;
  /** Things that happened. Each is a complete, capitalised sentence. */
  notes: string[];
  /** Things the user should look at. Each is a complete, capitalised sentence. */
  warnings: string[];
  addendum: AddendumStatus;
  /** The accepted addendum to keep in managed files, or null to remove it. */
  acceptedAddendum: { text: string; hash: string } | null;
}

function sameSettings(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface ApplyOptions {
  now?: () => Date;
  /**
   * Who is calling, for a document this machine has not trusted. `update` and
   * `daemon` mention such a document once per document hash and then stay
   * quiet; a declined document is mentioned only when it changes. Left out
   * (an explicit command such as `think team apply`), it is always mentioned.
   */
  channel?: NoticeChannel;
}

/**
 * Read the active cortex's team document and bring the local snapshot in line
 * with it. Never throws, never prompts, never touches the network.
 *
 * This updates the snapshot and reports the addendum's state; writing the
 * addendum into CLAUDE.md / AGENTS.md is `syncTeamAddendum` in
 * `team-addendum.ts`, which `runTeamApply` runs with `acceptedAddendum`.
 */
export function applyTeamSettings(options: ApplyOptions = {}): ApplyReport {
  const now = options.now ?? (() => new Date());
  const cortex = activeCortexName();
  const base: ApplyReport = {
    status: 'no-cortex',
    cortex,
    location: null,
    notes: [],
    warnings: [],
    addendum: { state: 'none' },
    acceptedAddendum: null,
  };
  if (!cortex) return base;

  const state = readCortexTeamState(cortex);
  const acceptedHash = state.addendum?.hash;
  const read = readTeamDocument(cortex);
  base.location = read.location;

  if (!isTeamTrusted(cortex)) {
    const declined = isTeamDeclined(cortex);
    // Not trusted: nothing is in force and nothing is kept, apart from which
    // document each channel has already mentioned.
    let noticed = state.noticed;
    if (read.found) {
      base.status = declined ? 'declined' : 'untrusted';
      const hash = documentHash(read.raw);
      const channel = options.channel;
      // A declined document was marked as mentioned when it was declined, so
      // an explicit command stays quiet about it too until it changes.
      const alreadySaid = declined
        ? state.noticed?.[channel ?? 'update'] === hash
        : channel !== undefined && state.noticed?.[channel] === hash;
      if (!alreadySaid) {
        base.warnings.push(
          declined
            ? `The team settings document for cortex "${cortex}", which you declined on this machine, has changed. ` +
                'Review it with `think team show`; `think team trust` applies it.'
            : `Cortex "${cortex}" carries a team settings document that is not applied on this machine. ` +
                'Review it with `think team show`, then `think team trust` to apply it or `think team decline` to dismiss it.',
        );
        if (channel !== undefined) noticed = { ...state.noticed, [channel]: hash };
      }
    } else {
      base.status = 'no-document';
    }
    if (state.applied || state.addendum || noticed !== state.noticed) {
      writeCortexTeamState(cortex, noticed ? { noticed } : {});
    }
    return base;
  }

  if (!read.found) {
    base.status = 'no-document';
    if (state.applied || state.addendum) {
      writeCortexTeamState(cortex, {});
      base.notes.push(`Cortex "${cortex}" no longer carries a team settings document; its settings no longer apply.`);
    }
    return base;
  }

  const parsed = parseTeamDocument(read.raw);
  if (!parsed.ok) {
    base.status = 'invalid';
    base.addendum = acceptedHash ? { state: 'accepted', acceptedHash } : { state: 'none' };
    base.acceptedAddendum = state.addendum ? { text: state.addendum.text, hash: state.addendum.hash } : null;
    base.warnings.push(
      `The team settings document for cortex "${cortex}" was refused: ${parsed.errors.join('; ')}.` +
        (state.applied ? ' The settings applied earlier stay in force.' : ' Nothing is applied.'),
    );
    return base;
  }
  for (const key of parsed.ignored) {
    base.warnings.push(`The team settings document has a key this think does not know and ignored: ${key}.`);
  }

  const { addendum: documentAddendum, ...settings } = parsed.settings;
  const hash = documentHash(read.raw);
  const changed = !state.applied || !sameSettings(state.applied.settings, settings);

  let nextAddendum = state.addendum;
  if (documentAddendum === undefined) {
    if (state.addendum) {
      nextAddendum = undefined;
      base.notes.push('The team document no longer has an addendum; it is removed from managed files.');
    }
    base.addendum = { state: 'none' };
  } else {
    const docHash = addendumHash(documentAddendum);
    if (acceptedHash === docHash) {
      base.addendum = { state: 'accepted', documentHash: docHash, acceptedHash };
    } else {
      base.addendum = { state: 'pending', documentHash: docHash, acceptedHash };
      base.warnings.push(
        (acceptedHash
          ? 'The team addendum (agent guidance) has changed; the version accepted on this machine stays in place. '
          : 'The team document has an addendum (agent guidance) that is not applied on this machine. ') +
          'View it with `think team addendum show`, then `think team addendum accept`.',
      );
    }
  }
  base.acceptedAddendum = nextAddendum ? { text: nextAddendum.text, hash: nextAddendum.hash } : null;

  if (changed || state.applied?.documentHash !== hash || nextAddendum !== state.addendum || state.noticed) {
    writeCortexTeamState(cortex, {
      applied: { documentHash: hash, appliedAt: changed ? now().toISOString() : state.applied!.appliedAt, settings },
      addendum: nextAddendum,
    });
  }
  base.status = changed ? 'applied' : 'unchanged';
  if (changed) base.notes.push(`Applied team settings from cortex "${cortex}".`);

  const versionWarning = minimumVersionWarning(settings.minimumThinkVersion);
  if (versionWarning) base.warnings.push(`${versionWarning} Run \`think update\`.`);

  for (const row of describeEffectiveSettings(settings)) {
    if (row.source === 'not-applied') {
      base.warnings.push(`Team default ${row.key} = ${row.teamValue} is not applied: ${row.reason}.`);
    }
  }
  return base;
}

/**
 * Accept the addendum currently in the active cortex's document, pinning its
 * exact text. `expectHash` is the full SHA-256 that `think team addendum show`
 * printed; the document is re-read here and its addendum must hash to exactly
 * that. A prefix is not enough: whoever writes the document could prepare two
 * texts that share a short prefix and swap them between `show` and `accept`.
 */
export function acceptTeamAddendum(
  options: { expectHash: string; now?: () => Date },
): { ok: true; cortex: string; addendum: AcceptedAddendum } | { ok: false; reason: string } {
  const expect = options.expectHash.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expect)) {
    return { ok: false, reason: 'the hash must be the full 64-character SHA-256 that `think team addendum show` prints' };
  }
  const cortex = activeCortexName();
  if (!cortex) return { ok: false, reason: 'no active cortex' };
  if (!isTeamTrusted(cortex)) {
    return { ok: false, reason: `team settings for cortex "${cortex}" are not trusted on this machine (\`think team trust\`)` };
  }
  const read = readTeamDocument(cortex);
  if (!read.found) return { ok: false, reason: `cortex "${cortex}" has no team settings document` };
  const parsed = parseTeamDocument(read.raw);
  if (!parsed.ok) return { ok: false, reason: `the team settings document was refused: ${parsed.errors.join('; ')}` };
  const text = parsed.settings.addendum;
  if (text === undefined) return { ok: false, reason: 'the team settings document has no addendum' };
  const hash = addendumHash(text);
  if (hash !== expect) {
    return {
      ok: false,
      reason: 'the addendum in the document does not have that hash (it may have changed); view it again with `think team addendum show`',
    };
  }
  const addendum: AcceptedAddendum = { hash, text, acceptedAt: (options.now ?? (() => new Date()))().toISOString() };
  writeCortexTeamState(cortex, { ...readCortexTeamState(cortex), addendum });
  return { ok: true, cortex, addendum };
}

/** Forget the accepted addendum for the active cortex. Returns whether one was recorded. */
export function clearAcceptedAddendum(): boolean {
  const cortex = activeCortexName();
  if (!cortex) return false;
  const state = readCortexTeamState(cortex);
  if (!state.addendum) return false;
  writeCortexTeamState(cortex, { ...state, addendum: undefined });
  return true;
}

/**
 * Settings think no longer reads, and the one line it says about each.
 *
 * A retired setting is accepted, never refused: a config file, a team
 * document, a script or a shell history that still sets one keeps working
 * exactly as it would without it, and gets a note instead of an error
 * (think 4.0 design D-38, "the way retired settings are today"). Nothing is
 * pruned from anyone's file either; a harmless key is not worth rewriting a
 * config for.
 *
 * Two releases retired settings, and the note names the right one:
 *
 *   think 3    the engram tier and `think curate` (AGT-1303).
 *   think 4.0  compaction (AGT-2854) and hiding (AGT-2856). Every key under
 *              `compaction` is retired, whatever its name, and so is
 *              `cortex.pruneSupersededGraceDays`. Retros became ordinary
 *              memories (AGT-2860), retiring the retro gate's two keys;
 *              recall ranks them like any memory (AGT-2862), retiring
 *              `recall.qualityBoost` and `recall.qualityPenalty`; and retro
 *              curation went with them (AGT-2861), retiring its keys and
 *              its `retro-dedupe` model-routing operation.
 */

export type RetiredIn = 'think 3' | 'think 4.0';

export interface RetiredSetting {
  /** Dotted key as written in config.json or `think config set`. */
  key: string;
  retiredIn: RetiredIn;
  /** What it did, or why it went: shown in brackets after the key. */
  why: string;
}

/** The `cortex.*` keys the engram tier removal orphaned (think 3, AGT-1303). */
const THINK_3_CORTEX_KEYS: Readonly<Record<string, string>> = {
  curateEveryN: 'paced `think curate`',
  engramTTLDays: 'set the engram tier TTL',
  curatorPromptCharCap: 'capped the engram curation prompt',
  selectivity: 'tuned the engram curator',
  granularity: 'tuned the engram curator',
  maxMemoriesPerRun: 'capped memories per `think curate` run',
  confirmBeforeCommit: 'prompted before `think curate` wrote memories',
  idleWindowMinutes: 'gated `think curate --if-idle`',
  staleWindowMinutes: 'gated `think curate --if-idle`',
};

/** The `cortex.*` keys think 4.0 retired. */
const THINK_4_CORTEX_KEYS: Readonly<Record<string, string>> = {
  pruneSupersededGraceDays: 'nothing is hidden any more',
  retroMinLength: 'retros are ordinary memories',
  retroNearDupThreshold: 'retros are ordinary memories',
  curationIntervalHours: 'retro curation was removed',
  retroValueSignal: 'retro curation was removed',
  retroRelegateAfterRuns: 'retro curation was removed',
};

/** The `recall.*` keys think 4.0 retired. */
const THINK_4_RECALL_KEYS: Readonly<Record<string, string>> = {
  qualityBoost: 'recall ranks retros like any memory',
  qualityPenalty: 'recall ranks retros like any memory',
};

const COMPACTION_WHY = 'compaction was removed';

/**
 * The `compaction.*` keys 3.x read. Every key under `compaction` counts as
 * retired, whatever its name (see `retiredConfigKey`); these are the ones
 * with an entry in RETIRED_CONFIG_KEYS.
 */
const RETIRED_COMPACTION_KEYS = [
  'enabled',
  'triageThreshold',
  'supersedeMinCosine',
  'supersedes',
  'glossaryPath',
  'startupBackfill',
  'startupBackfillCap',
  'designated',
  'designatedIntervalMinutes',
] as const;

/**
 * Model-routing operations think 4.0 retired, keyed by the
 * `cortex.llm.operations.<name>` (or team `llm.operations.<name>`) key.
 */
export const RETIRED_OPERATIONS: Readonly<Record<string, string>> = {
  compaction: COMPACTION_WHY,
  supersession: 'think no longer makes that model call',
  'retro-dedupe': 'retro curation was removed',
};

/** The retired keys with a fixed name. Use `retiredConfigKey` to look one up. */
export const RETIRED_CONFIG_KEYS: ReadonlyMap<string, RetiredSetting> = new Map(
  [
    ...Object.entries(THINK_3_CORTEX_KEYS).map(([k, why]) => ({ key: `cortex.${k}`, retiredIn: 'think 3' as const, why })),
    ...Object.entries(THINK_4_CORTEX_KEYS).map(([k, why]) => ({ key: `cortex.${k}`, retiredIn: 'think 4.0' as const, why })),
    ...Object.entries(THINK_4_RECALL_KEYS).map(([k, why]) => ({ key: `recall.${k}`, retiredIn: 'think 4.0' as const, why })),
    ...RETIRED_COMPACTION_KEYS.map((k) => ({ key: `compaction.${k}`, retiredIn: 'think 4.0' as const, why: COMPACTION_WHY })),
  ].map((s) => [s.key, s]),
);

/** Segments that would alias Object.prototype if used as a key. */
const UNSAFE_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * The retired setting a dotted key names, or undefined when it names none:
 * a key in RETIRED_CONFIG_KEYS, or any `compaction.<name>`, whatever the
 * name, so `think config set` / `get` treat the block the same way config
 * loading does. Only one level under `compaction` counts.
 */
export function retiredConfigKey(key: string): RetiredSetting | undefined {
  const known = RETIRED_CONFIG_KEYS.get(key);
  if (known) return known;
  const match = /^compaction\.([^.]+)$/.exec(key);
  if (!match || UNSAFE_SEGMENTS.has(match[1])) return undefined;
  return { key, retiredIn: 'think 4.0', why: COMPACTION_WHY };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The retired settings present in a parsed config.json, in a fixed order:
 * the known `cortex.*` keys, the known `recall.*` keys, then every key under
 * `compaction`. Any key under
 * `compaction` counts, so a key 3.x never had is reported rather than silently
 * kept; a `compaction` value that is not an object is reported as itself.
 */
export function retiredSettingsInConfig(config: unknown): RetiredSetting[] {
  if (!isPlainObject(config)) return [];
  const found: RetiredSetting[] = [];
  const cortex = config.cortex;
  if (isPlainObject(cortex)) {
    for (const key of [...Object.keys(THINK_3_CORTEX_KEYS), ...Object.keys(THINK_4_CORTEX_KEYS)]) {
      if (cortex[key] !== undefined) found.push(RETIRED_CONFIG_KEYS.get(`cortex.${key}`)!);
    }
  }
  const recall = config.recall;
  if (isPlainObject(recall)) {
    for (const key of Object.keys(THINK_4_RECALL_KEYS)) {
      if (recall[key] !== undefined) found.push(RETIRED_CONFIG_KEYS.get(`recall.${key}`)!);
    }
  }
  const compaction = config.compaction;
  if (isPlainObject(compaction)) {
    for (const key of Object.keys(compaction)) {
      if (compaction[key] === undefined) continue;
      found.push(retiredConfigKey(`compaction.${key}`) ?? { key: `compaction.${key}`, retiredIn: 'think 4.0', why: COMPACTION_WHY });
    }
  } else if (compaction !== undefined) {
    found.push({ key: 'compaction', retiredIn: 'think 4.0', why: COMPACTION_WHY });
  }
  return found;
}

/**
 * One line per release for the settings found, ready for stderr. The
 * think 3 line keeps its old wording. `where` names the file they can be
 * deleted from.
 */
export function retiredSettingsNotes(settings: RetiredSetting[], where: string): string[] {
  const lines: string[] = [];
  const think3 = settings.filter((s) => s.retiredIn === 'think 3');
  if (think3.length > 0) {
    const listed = think3.map((s) => `${s.key} (${s.why})`).join(', ');
    lines.push(
      `think: ${listed} ${think3.length === 1 ? 'is' : 'are'} no longer used — the engram tier was removed in think 3. Safe to delete from ${where}.`,
    );
  }
  const think4 = settings.filter((s) => s.retiredIn === 'think 4.0');
  if (think4.length > 0) {
    const listed = think4.map((s) => `${s.key} (${s.why})`).join(', ');
    lines.push(
      `think: ${listed} ${think4.length === 1 ? 'was' : 'were'} retired in think 4.0 and ${think4.length === 1 ? 'is' : 'are'} no longer used. Safe to delete from ${where}.`,
    );
  }
  return lines;
}

/** The note `think config set` / `get` prints for one retired key. */
export function retiredKeyNote(setting: RetiredSetting): string {
  if (setting.retiredIn === 'think 3') {
    return `think: ${setting.key} is no longer used — the engram tier was removed in think 3.`;
  }
  return `think: ${setting.key} was retired in think 4.0 and is no longer used (${setting.why}).`;
}

/**
 * Compaction settings (think-cli#121, #133).
 *
 * Compaction itself was removed in think 4.0 (AGT-2854), so none of these
 * settings does anything any more. `compaction.supersedes` is still parsed
 * and shown by `think team show` until AGT-2858 retires it with a note.
 *
 * The backfill settings — `startupBackfill`, `startupBackfillCap`,
 * `designated`, `designatedIntervalMinutes` — no longer do anything: the
 * daemon picks nothing up for compaction at start or on a timer (think 4.0,
 * AGT-2853). They are still accepted (in config.json and in a team document),
 * `resolveBackfillConfig` still resolves the mode for `think team show`, and
 * `retiredBackfillKeysSet` names the ones set so the daemon can say once that
 * they are ignored.
 */

import type { CompactionConfig } from './config.js';

export const STARTUP_BACKFILL_MODES = ['own', 'all', 'off'] as const;
export type StartupBackfillMode = (typeof STARTUP_BACKFILL_MODES)[number];

export const DEFAULT_STARTUP_BACKFILL_MODE: StartupBackfillMode = 'all';

/** The backfill keys that no longer do anything (AGT-2853). */
export const RETIRED_BACKFILL_KEYS = [
  'startupBackfill',
  'startupBackfillCap',
  'designated',
  'designatedIntervalMinutes',
] as const;

/** The retired backfill keys present in `compaction`, in a fixed order. */
export function retiredBackfillKeysSet(compaction: CompactionConfig | undefined): string[] {
  const raw = (compaction ?? {}) as Record<string, unknown>;
  return RETIRED_BACKFILL_KEYS.filter((key) => raw[key] !== undefined);
}

/**
 * `compaction.supersedes` (think-cli#133): what happens to the older entries
 * a compaction says its new entry replaces.
 *
 *   "apply"  hide them from recall on this machine (the default, and the
 *            behaviour before this setting).
 *   "hold"   hide nothing; record each one as a proposal for
 *            `think supersession list --proposed`.
 *   "off"    hide nothing and record nothing.
 *
 * The compacted entry is written the same way in all three.
 */
export const SUPERSEDES_MODES = ['apply', 'hold', 'off'] as const;
export type SupersedesMode = (typeof SUPERSEDES_MODES)[number];
export const DEFAULT_SUPERSEDES_MODE: SupersedesMode = 'apply';

export interface ResolvedSupersedesMode {
  mode: SupersedesMode;
  /** One line per value that was invalid and what was used instead. */
  problems: string[];
}

/**
 * Local config wins; a trusted team document supplies the default only when
 * the local key is absent. An unrecognised local value resolves to `"hold"`,
 * not to the default: someone who wrote `"none"` meant to stop entries being
 * hidden, and `"hold"` hides nothing and loses nothing.
 */
export function resolveSupersedesMode(
  compaction: CompactionConfig | undefined,
  teamMode?: SupersedesMode,
): ResolvedSupersedesMode {
  const raw = ((compaction ?? {}) as Record<string, unknown>)['supersedes'];
  if (raw === undefined) return { mode: teamMode ?? DEFAULT_SUPERSEDES_MODE, problems: [] };
  if (typeof raw === 'string' && (SUPERSEDES_MODES as readonly string[]).includes(raw)) {
    return { mode: raw as SupersedesMode, problems: [] };
  }
  return {
    mode: 'hold',
    problems: [
      `compaction.supersedes is ${describe(raw)}; it must be one of ${SUPERSEDES_MODES.join(', ')}. ` +
      'Compaction hides nothing and records proposals ("hold") until it is fixed.',
    ],
  };
}

export interface ResolvedBackfillConfig {
  /**
   * The `compaction.startupBackfill` value in force, shown by
   * `think team show`. Nothing acts on it any more.
   */
  mode: StartupBackfillMode;
}

/**
 * Local config wins; a trusted team document (think-cli#123) supplies the
 * default only when the local key is absent. An invalid local value reads as
 * `"off"`, not the team's value.
 */
export function resolveBackfillConfig(
  compaction: CompactionConfig | undefined,
  teamMode?: StartupBackfillMode,
): ResolvedBackfillConfig {
  const rawMode = ((compaction ?? {}) as Record<string, unknown>)['startupBackfill'];
  if (rawMode === undefined) return { mode: teamMode ?? DEFAULT_STARTUP_BACKFILL_MODE };
  if (typeof rawMode === 'string' && (STARTUP_BACKFILL_MODES as readonly string[]).includes(rawMode)) {
    return { mode: rawMode as StartupBackfillMode };
  }
  return { mode: 'off' };
}

function describe(value: unknown): string {
  const text = typeof value === 'string' ? `"${value}"` : JSON.stringify(value) ?? String(value);
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

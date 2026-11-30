/**
 * Resolve the compaction backfill settings (think-cli#121).
 *
 *   compaction.startupBackfill        "own" | "all" | "off"   default "all"
 *   compaction.startupBackfillCap     1..10000                default 100
 *   compaction.designated             boolean                 default false
 *   compaction.designatedIntervalMinutes  1..1440             default 15
 *
 * The config file is hand-edited JSON, so every value is checked here and a
 * bad one is reported, never guessed at. The rule for the mode matters most:
 * an unrecognised `startupBackfill` resolves to `"off"`, not to the default
 * `"all"`. Someone who wrote `"mine"` meant to narrow the backfill, and
 * compacting every author's entries with this machine's model is the one
 * outcome they were trying to avoid.
 */

import type { CompactionConfig } from './config.js';

export const STARTUP_BACKFILL_MODES = ['own', 'all', 'off'] as const;
export type StartupBackfillMode = (typeof STARTUP_BACKFILL_MODES)[number];

export const DEFAULT_STARTUP_BACKFILL_MODE: StartupBackfillMode = 'all';
export const DEFAULT_STARTUP_BACKFILL_CAP = 100;
export const MAX_STARTUP_BACKFILL_CAP = 10_000;
export const DEFAULT_DESIGNATED_INTERVAL_MINUTES = 15;
export const MAX_DESIGNATED_INTERVAL_MINUTES = 24 * 60;

export interface ResolvedBackfillConfig {
  /** Whose raw entries the daemon picks up on its own. */
  mode: StartupBackfillMode;
  /** Most entries enqueued per cortex per pass (startup or designated). */
  cap: number;
  /** True when this peer compacts continuously for the whole cortex. */
  designated: boolean;
  /** Minutes between designated-compactor passes. */
  designatedIntervalMinutes: number;
  /** One line per value that was invalid and what was used instead. */
  problems: string[];
}

export function resolveBackfillConfig(
  compaction: CompactionConfig | undefined,
  teamMode?: StartupBackfillMode,
): ResolvedBackfillConfig {
  const problems: string[] = [];
  const raw = (compaction ?? {}) as Record<string, unknown>;

  // Local config wins; a trusted team document (think-cli#123) supplies the
  // default only when the local key is absent. An invalid local value still
  // means off: it is not papered over by the team default.
  let mode: StartupBackfillMode = teamMode ?? DEFAULT_STARTUP_BACKFILL_MODE;
  const rawMode = raw['startupBackfill'];
  if (rawMode !== undefined) {
    if (typeof rawMode === 'string' && (STARTUP_BACKFILL_MODES as readonly string[]).includes(rawMode)) {
      mode = rawMode as StartupBackfillMode;
    } else {
      mode = 'off';
      problems.push(
        `compaction.startupBackfill is ${describe(rawMode)}; it must be one of ${STARTUP_BACKFILL_MODES.join(', ')}. ` +
        'Startup backfill is OFF until it is fixed.',
      );
    }
  }

  const cap = boundedInt(
    raw['startupBackfillCap'],
    'compaction.startupBackfillCap',
    DEFAULT_STARTUP_BACKFILL_CAP,
    MAX_STARTUP_BACKFILL_CAP,
    problems,
  );

  let designated = false;
  const rawDesignated = raw['designated'];
  if (rawDesignated !== undefined) {
    if (typeof rawDesignated === 'boolean') {
      designated = rawDesignated;
    } else {
      problems.push(
        `compaction.designated is ${describe(rawDesignated)}; it must be true or false. Using false.`,
      );
    }
  }

  const designatedIntervalMinutes = boundedInt(
    raw['designatedIntervalMinutes'],
    'compaction.designatedIntervalMinutes',
    DEFAULT_DESIGNATED_INTERVAL_MINUTES,
    MAX_DESIGNATED_INTERVAL_MINUTES,
    problems,
  );

  if (designated && compaction?.enabled === false) {
    problems.push(
      'compaction.designated is true but compaction.enabled is false; this machine compacts nothing until compaction is enabled.',
    );
  }

  return { mode, cap, designated, designatedIntervalMinutes, problems };
}

function boundedInt(
  value: unknown,
  name: string,
  fallback: number,
  max: number,
  problems: string[],
): number {
  if (value === undefined) return fallback;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max) return value;
  problems.push(`${name} is ${describe(value)}; it must be an integer from 1 to ${max}. Using ${fallback}.`);
  return fallback;
}

function describe(value: unknown): string {
  const text = typeof value === 'string' ? `"${value}"` : JSON.stringify(value) ?? String(value);
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

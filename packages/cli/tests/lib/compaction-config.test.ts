/**
 * Resolvers in lib/compaction-config.ts. Compaction itself was removed in
 * think 4.0 (AGT-2854), but these still resolve the old settings for
 * `think team show` and the daemon's retired-key note, until AGT-2858.
 * Moved unchanged from the deleted tests/daemon/compaction/backfill.test.ts.
 */

import { describe, it, expect } from 'vitest';

describe('resolveBackfillConfig (#121)', () => {
  it('defaults to all', async () => {
    const { resolveBackfillConfig } = await import('../../src/lib/compaction-config.js');
    expect(resolveBackfillConfig(undefined)).toEqual({ mode: 'all' });
    expect(resolveBackfillConfig({ enabled: true })).toEqual({ mode: 'all' });
  });

  it('takes a team default only when the local key is absent (#123)', async () => {
    const { resolveBackfillConfig } = await import('../../src/lib/compaction-config.js');
    expect(resolveBackfillConfig(undefined, 'own')).toEqual({ mode: 'own' });
    expect(resolveBackfillConfig({ startupBackfill: 'all' }, 'off')).toEqual({ mode: 'all' });
    // An invalid local value reads as off; the team default does not paper over it.
    expect(resolveBackfillConfig({ startupBackfill: 'everyone' as never }, 'all')).toEqual({ mode: 'off' });
  });

  it('accepts each valid value, and an unrecognised one reads as OFF, never all', async () => {
    const { resolveBackfillConfig } = await import('../../src/lib/compaction-config.js');
    for (const mode of ['own', 'all', 'off'] as const) {
      expect(resolveBackfillConfig({ startupBackfill: mode })).toEqual({ mode });
    }
    for (const bad of ['mine', 'ALL', '', true, 1, null]) {
      expect(resolveBackfillConfig({ startupBackfill: bad as never }).mode).toBe('off');
    }
  });
});

describe('retiredBackfillKeysSet (AGT-2853)', () => {
  it('names the backfill keys that are set, whatever their value, and nothing else', async () => {
    const { retiredBackfillKeysSet } = await import('../../src/lib/compaction-config.js');
    expect(retiredBackfillKeysSet(undefined)).toEqual([]);
    expect(retiredBackfillKeysSet({ enabled: true, supersedes: 'off' })).toEqual([]);
    expect(retiredBackfillKeysSet({
      designatedIntervalMinutes: 1.5,
      designated: true,
      startupBackfillCap: 25,
      startupBackfill: 'own',
    })).toEqual(['startupBackfill', 'startupBackfillCap', 'designated', 'designatedIntervalMinutes']);
  });
});

// ---------------------------------------------------------------------------
// resolveSupersedesMode
// ---------------------------------------------------------------------------

describe('resolveSupersedesMode (#133)', () => {
  it('defaults to apply, and accepts each valid value', async () => {
    const { resolveSupersedesMode } = await import('../../src/lib/compaction-config.js');
    expect(resolveSupersedesMode(undefined)).toEqual({ mode: 'apply', problems: [] });
    expect(resolveSupersedesMode({ enabled: true })).toEqual({ mode: 'apply', problems: [] });
    for (const mode of ['apply', 'hold', 'off'] as const) {
      expect(resolveSupersedesMode({ supersedes: mode })).toEqual({ mode, problems: [] });
    }
  });

  it('takes a team default only when the local key is absent', async () => {
    const { resolveSupersedesMode } = await import('../../src/lib/compaction-config.js');
    expect(resolveSupersedesMode(undefined, 'off')).toEqual({ mode: 'off', problems: [] });
    expect(resolveSupersedesMode({ supersedes: 'apply' }, 'off').mode).toBe('apply');
  });

  it('an unrecognised value means HOLD, never apply, and says so', async () => {
    const { resolveSupersedesMode } = await import('../../src/lib/compaction-config.js');
    for (const bad of ['none', 'OFF', '', false, 0, null, ['off']]) {
      const resolved = resolveSupersedesMode({ supersedes: bad as never }, 'apply');
      expect(resolved.mode).toBe('hold');
      expect(resolved.problems).toHaveLength(1);
      expect(resolved.problems[0]).toContain('compaction.supersedes');
      expect(resolved.problems[0]).toContain('apply, hold, off');
    }
  });
});

/**
 * AGT-2862 (think 4.0, D-32) — retros are ordinary memories, so recall records
 * no retro statistics and `think retro-usage` has nothing to show. It stays
 * registered hidden (the removed-commands pointer pattern, AGT-1325) so an
 * upgrading user sees one line saying it was removed. The retired
 * `recall.qualityBoost` / `recall.qualityPenalty` settings get the shared
 * retired-setting note (AGT-2858).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Command } from 'commander';
import { retroUsageCommand } from '../../src/commands/removed-commands.js';
import { retiredConfigKey, retiredSettingsInConfig } from '../../src/lib/retired-settings.js';

describe('think retro-usage is removed (AGT-2862 AC3)', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let prevExitCode: typeof process.exitCode;

  beforeEach(() => {
    prevExitCode = process.exitCode;
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    process.exitCode = prevExitCode;
    vi.restoreAllMocks();
  });

  for (const args of [['retro-usage'], ['retro-usage', '--json']]) {
    it(`think ${args.join(' ')} prints one line saying it was removed in 4.0 and exits non-zero`, async () => {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(retroUsageCommand);
      await prog.parseAsync(['node', 'think', ...args]);
      const stderr = stderrSpy.mock.calls.flat().join('');

      expect(process.exitCode).toBe(1);
      expect(stdoutSpy.mock.calls.flat().join('')).toBe('');
      expect(stderr).toContain('think retro-usage was removed in 4.0');
      expect(stderr.trimEnd().split('\n')).toHaveLength(1);
    });
  }
});

describe('recall.qualityBoost / qualityPenalty are retired settings (AGT-2862)', () => {
  it('both keys resolve to a think 4.0 retired setting', () => {
    for (const key of ['recall.qualityBoost', 'recall.qualityPenalty']) {
      expect(retiredConfigKey(key)).toMatchObject({ key, retiredIn: 'think 4.0' });
    }
    expect(retiredConfigKey('recall.contextBoost')).toBeUndefined();
  });

  it('a config carrying them reports both, and nothing for live recall keys', () => {
    const found = retiredSettingsInConfig({ recall: { qualityBoost: 0.2, qualityPenalty: 0, contextBoost: 0.1, relevanceFloor: 0.5 } });
    expect(found.map((s) => s.key)).toEqual(['recall.qualityBoost', 'recall.qualityPenalty']);
  });
});

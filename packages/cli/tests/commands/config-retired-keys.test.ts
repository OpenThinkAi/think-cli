/**
 * AGT-1303 AC6 — setting a key the engram tier removal orphaned prints a
 * "no longer used" note; it does not fail.
 *
 * This exists because the failure mode is invisible by inspection: if a key is
 * in `RETIRED_KEYS` but not in `ALLOWED_KEYS`, `think config set` rejects it
 * with "Unknown config key" and exits 1 *before* the advisory branch runs —
 * which is precisely the failure AC6 forbids, produced by code that reads as
 * though it handles the key. config-cmd.ts now derives ALLOWED_KEYS from
 * RETIRED_KEYS so the two cannot drift; this test pins the behaviour end to
 * end for every key rather than trusting that derivation stays in place.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { configCommand } from '../../src/commands/config-cmd.js';
import { getConfigDir } from '../../src/lib/config.js';

// Every key AGT-1303 orphaned. Kept as a literal list, not imported from the
// source, so that deleting a key from RETIRED_KEYS fails this test instead of
// silently shrinking what it checks.
const RETIRED = [
  'cortex.curateEveryN',
  'cortex.engramTTLDays',
  'cortex.curatorPromptCharCap',
  'cortex.selectivity',
  'cortex.granularity',
  'cortex.maxMemoriesPerRun',
  'cortex.confirmBeforeCommit',
  'cortex.idleWindowMinutes',
  'cortex.staleWindowMinutes',
];

describe('think config set — retired engram-tier keys (AGT-1303 AC6)', () => {
  let originalHome: string | undefined;
  let tmpHome: string;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stderr: ReturnType<typeof vi.spyOn>;
  let logs: string[];

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-retired-keys-'));
    process.env.THINK_HOME = tmpHome;

    logs = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { logs.push(String(line)); });
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    // `config set` calls process.exit(1) on a rejected key — turn that into a
    // throw so a regression surfaces as a failed assertion, not a dead worker.
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function makeProgram(): Command {
    const prog = new Command();
    prog.addCommand(configCommand);
    return prog;
  }

  for (const key of RETIRED) {
    it(`accepts ${key} with a note instead of rejecting it`, async () => {
      await makeProgram().parseAsync(['node', 'think', 'config', 'set', key, '5']);

      // Not a failure: no process.exit, and the write is confirmed on stdout.
      expect(exitSpy).not.toHaveBeenCalled();
      expect(logs.join('\n')).toContain(`${key} = 5`);

      // ...and the user is told it will have no effect.
      const notes = stderr.mock.calls.flat().join('');
      expect(notes).toContain(key);
      expect(notes).toContain('no longer used');

      // The value really landed in the config file — "accepted" means written,
      // not swallowed.
      const configPath = join(getConfigDir(), 'config.json');
      expect(existsSync(configPath)).toBe(true);
      const persisted = JSON.parse(readFileSync(configPath, 'utf-8')) as {
        cortex?: Record<string, unknown>;
      };
      expect(persisted.cortex?.[key.slice('cortex.'.length)]).toBe(5);
    });
  }

  it('still rejects a genuinely unknown key', async () => {
    // The retired-key allowance must not have widened into "accept anything".
    await expect(
      makeProgram().parseAsync(['node', 'think', 'config', 'set', 'cortex.notARealKey', '5']),
    ).rejects.toThrow(/process\.exit\(1\)/);
    expect(logs.join('\n')).toMatch(/Unknown config key/);
  });

  // think 4.0 (AGT-2858): every compaction.* key, and the hiding grace window.
  const RETIRED_IN_4 = [
    'compaction.enabled',
    'compaction.triageThreshold',
    'compaction.supersedeMinCosine',
    'compaction.supersedes',
    'compaction.glossaryPath',
    'compaction.startupBackfill',
    'compaction.startupBackfillCap',
    'compaction.designated',
    'compaction.designatedIntervalMinutes',
    'cortex.pruneSupersededGraceDays',
    'cortex.retroMinLength',
    'cortex.retroNearDupThreshold',
    'cortex.curationIntervalHours',
    'cortex.retroRelegateAfterRuns',
    'cortex.retroValueSignal',
  ];

  // AGT-2860: the retro gate's two keys say why they went.
  for (const key of ['cortex.retroMinLength', 'cortex.retroNearDupThreshold']) {
    it(`gives ${key} the "retros are ordinary memories" reason`, async () => {
      await makeProgram().parseAsync(['node', 'think', 'config', 'set', key, '5']);
      const notes = stderr.mock.calls.flat().join('');
      expect(notes).toContain(`think: ${key} was retired in think 4.0 and is no longer used (retros are ordinary memories).`);
    });
  }

  // AGT-2861: retro curation's two keys say why they went.
  for (const key of ['cortex.curationIntervalHours', 'cortex.retroRelegateAfterRuns', 'cortex.retroValueSignal']) {
    it(`gives ${key} the "retro curation was removed" reason`, async () => {
      await makeProgram().parseAsync(['node', 'think', 'config', 'set', key, '5']);
      const notes = stderr.mock.calls.flat().join('');
      expect(notes).toContain(`think: ${key} was retired in think 4.0 and is no longer used (retro curation was removed).`);
    });
  }

  for (const key of RETIRED_IN_4) {
    it(`accepts ${key} with a "retired in think 4.0" note`, async () => {
      await makeProgram().parseAsync(['node', 'think', 'config', 'set', key, '5']);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(logs.join('\n')).toContain(`${key} = 5`);
      const notes = stderr.mock.calls.flat().join('');
      expect(notes).toContain(`think: ${key} was retired in think 4.0 and is no longer used`);
      expect(notes).not.toMatch(/think 3/);
    });
  }

  it('think config set compaction.supersedes off exits 0 and says it was retired in 4.0 (AGT-2858 AC2)', async () => {
    await makeProgram().parseAsync(['node', 'think', 'config', 'set', 'compaction.supersedes', 'off']);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(stderr.mock.calls.flat().join('')).toBe(
      'think: compaction.supersedes was retired in think 4.0 and is no longer used (compaction was removed).\n',
    );
    // Any value is accepted: nothing reads it, so there is nothing to check it against.
    stderr.mockClear();
    await makeProgram().parseAsync(['node', 'think', 'config', 'set', 'compaction.supersedes', 'whatever']);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(stderr.mock.calls.flat().join('')).toContain('retired in think 4.0');
  });

  it('think config get on a retired key says it was retired, set or not', async () => {
    await makeProgram().parseAsync(['node', 'think', 'config', 'get', 'compaction.designated']);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('compaction.designated is not set');
    expect(stderr.mock.calls.flat().join('')).toContain('think: compaction.designated was retired in think 4.0');

    await makeProgram().parseAsync(['node', 'think', 'config', 'set', 'compaction.supersedes', 'off']);
    logs.length = 0;
    stderr.mockClear();
    await makeProgram().parseAsync(['node', 'think', 'config', 'get', 'compaction.supersedes']);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('"off"');
    // Never named twice. (config loading's note fires once per process, and
    // this test file shares one process, so which of the two notes names it
    // depends on the tests before; a fresh CLI run prints exactly one.)
    const notes = stderr.mock.calls.flat().join('');
    expect((notes.match(/compaction\.supersedes/g) ?? []).length).toBeLessThanOrEqual(1);
  });

  it('accepts any key under compaction, as config loading does', async () => {
    await makeProgram().parseAsync(['node', 'think', 'config', 'set', 'compaction.someFutureKey', '1']);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(stderr.mock.calls.flat().join('')).toContain(
      'think: compaction.someFutureKey was retired in think 4.0 and is no longer used (compaction was removed).',
    );
    // One level only, and never a prototype key.
    for (const key of ['compaction.a.b', 'compaction.__proto__', 'compaction.']) {
      await expect(
        makeProgram().parseAsync(['node', 'think', 'config', 'set', key, '1']),
      ).rejects.toThrow(/process\.exit\(1\)/);
    }
  });

  it('names a retired key once when config.json already sets it (fresh process)', async () => {
    // A fresh module graph = a fresh CLI process: getConfig's note has not fired.
    vi.resetModules();
    const { configCommand: freshConfig } = await import('../../src/commands/config-cmd.js');
    const { saveConfig: freshSave } = await import('../../src/lib/config.js');
    freshSave({ peerId: 'p', syncPort: 47821, compaction: { supersedes: 'hold' } });
    for (const args of [['set', 'compaction.supersedes', 'off'], ['get', 'compaction.supersedes']]) {
      vi.resetModules();
      const mod = args[0] === 'set' ? freshConfig : (await import('../../src/commands/config-cmd.js')).configCommand;
      stderr.mockClear();
      await new Command().addCommand(mod).parseAsync(['node', 'think', 'config', ...args]);
      expect(exitSpy).not.toHaveBeenCalled();
      const notes = stderr.mock.calls.flat().join('');
      expect(notes.match(/compaction\.supersedes/g)).toHaveLength(1);
      expect(notes).toContain('compaction.supersedes (compaction was removed) was retired in think 4.0');
    }
  });
});


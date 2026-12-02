/**
 * AGT-2861 — think 4.0 removed `think curate-retros` and `think retro-migrate`:
 * retros are ordinary memories now (AGT-2860), so neither has anything to
 * work on. Each stays registered hidden (the removed-commands pointer
 * pattern, AGT-1325) so an upgrading user sees one line saying it was
 * removed. The daemon no longer runs a retro curation loop.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { curateRetrosCommand, retroMigrateCommand } from '../../src/commands/removed-commands.js';

const PKG_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const DIST_INDEX = join(PKG_ROOT, 'dist', 'index.js');

describe('think curate-retros and think retro-migrate are removed (AGT-2861 AC2)', () => {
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

  async function run(args: string[]): Promise<{ stderr: string; stdout: string }> {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(curateRetrosCommand);
    prog.addCommand(retroMigrateCommand);
    await prog.parseAsync(['node', 'think', ...args]);
    return {
      stderr: stderrSpy.mock.calls.flat().join(''),
      stdout: stdoutSpy.mock.calls.flat().join(''),
    };
  }

  // The old flags still reach the pointer.
  for (const args of [
    ['curate-retros'],
    ['curate-retros', '--dry-run', '--cortex', 'think-cli'],
    ['retro-migrate'],
    ['retro-migrate', '--to', 'engineering', '--from', 'a,b', '--apply'],
  ]) {
    it(`think ${args.join(' ')} prints one line saying it was removed in 4.0 and exits non-zero`, async () => {
      const { stderr, stdout } = await run(args);

      expect(process.exitCode).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toContain(`think ${args[0]} was removed in 4.0`);
      expect(stderr).not.toMatch(/unknown (command|option)/i);
      expect(stderr.trimEnd().split('\n')).toHaveLength(1);
    });
  }
});

describe('the daemon runs no retro curation loop (AGT-2861 AC1)', () => {
  it('daemon/index.ts starts no curation loop and serves no retro_migrate method', () => {
    const src = readFileSync(join(PKG_ROOT, 'src', 'daemon', 'index.ts'), 'utf-8');
    expect(src).not.toMatch(/curation-loop|startCurationLoop/);
    expect(src).not.toContain("'retro_migrate'");
    expect(existsSync(join(PKG_ROOT, 'src', 'daemon', 'curation-loop.ts'))).toBe(false);
  });
});

describe.skipIf(!existsSync(DIST_INDEX))('think --help no longer lists curate-retros or retro-migrate (AGT-2861)', () => {
  it('the commands are hidden', () => {
    const thinkHome = mkdtempSync(join(tmpdir(), 'think-agt2861-'));
    try {
      const r = spawnSync(process.execPath, [DIST_INDEX, '--help'], {
        env: { ...process.env, THINK_HOME: thinkHome, NO_COLOR: '1' },
        encoding: 'utf-8',
        timeout: 30_000,
      });
      expect(r.stdout).not.toMatch(/^\s+(curate-retros|retro-migrate)(\s|$)/m);
    } finally {
      rmSync(thinkHome, { recursive: true, force: true });
    }
  }, 30_000);
});

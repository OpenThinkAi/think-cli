/**
 * AGT-2863 — think 4.0 removed `think brief` (D-33). It existed mainly to
 * surface a repo's retros at task start; retros are ordinary memories now, so
 * recall does that job. The name stays registered hidden (the
 * removed-commands pointer pattern, AGT-1325) so an upgrading user sees one
 * line pointing at `think recall`, and no instruction block think writes
 * mentions it.
 *
 * In-process against the exported command objects, like
 * supersession-expand-removed.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { briefCommand } from '../../src/commands/removed-commands.js';
import { buildBlock } from '../../src/commands/init.js';
import { RECALL_MODES, type RecallVariant } from '../../src/lib/recall-mode.js';

const PKG_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const DIST_INDEX = join(PKG_ROOT, 'dist', 'index.js');

describe('think brief is removed (AGT-2863 AC1)', () => {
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
    prog.option('-C, --cortex <name>');
    prog.addCommand(briefCommand);
    await prog.parseAsync(['node', 'think', ...args]);
    return {
      stderr: stderrSpy.mock.calls.flat().join(''),
      stdout: stdoutSpy.mock.calls.flat().join(''),
    };
  }

  // The old query argument and flags still reach the pointer.
  for (const args of [
    ['brief'],
    ['brief', 'migrations'],
    ['brief', '--context', 'think-cli'],
    ['brief', '--limit', '3', '--days', '7', '--no-sync'],
    ['-C', 'engineering', 'brief'],
  ]) {
    it(`think ${args.join(' ')} prints one line pointing to think recall and exits non-zero`, async () => {
      const { stderr, stdout } = await run(args);

      expect(process.exitCode).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toContain('think brief was removed in 4.0');
      expect(stderr).toContain('think recall');
      expect(stderr).not.toMatch(/unknown (command|option)/i);
      expect(stderr.trimEnd().split('\n')).toHaveLength(1);
    });
  }
});

describe('no instruction block think writes mentions think brief (AGT-2863 AC2)', () => {
  const variants: RecallVariant[] = ['both', ...RECALL_MODES];
  for (const minimal of [false, true]) {
    for (const recall of variants) {
      it(`buildBlock(minimal=${minimal}, recall=${recall})`, () => {
        expect(buildBlock(minimal, recall)).not.toMatch(/think brief/);
      });
    }
  }
});

describe.skipIf(!existsSync(DIST_INDEX))('think --help no longer lists brief (AGT-2863)', () => {
  it('the command is hidden', () => {
    const thinkHome = mkdtempSync(join(tmpdir(), 'think-agt2863-'));
    try {
      const r = spawnSync(process.execPath, [DIST_INDEX, '--help'], {
        env: { ...process.env, THINK_HOME: thinkHome, NO_COLOR: '1' },
        encoding: 'utf-8',
        timeout: 30_000,
      });
      expect(r.stdout).not.toMatch(/^\s+brief(\s|$)/m);
    } finally {
      rmSync(thinkHome, { recursive: true, force: true });
    }
  }, 30_000);
});

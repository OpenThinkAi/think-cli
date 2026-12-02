/**
 * AGT-2857 — think 4.0 removed `think supersession` and `think expand`: both
 * only inspected hiding and compaction, which 4.0 removes. Each stays
 * registered hidden (the removed-commands pointer pattern, AGT-1325) so an
 * upgrading user sees one line saying it was removed. The MCP server no
 * longer offers `think_expand` (asserted in tests/mcp/tools-316.test.ts).
 *
 * In-process against the exported command objects, like
 * compaction-removed.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { supersessionCommand, expandCommand } from '../../src/commands/removed-commands.js';

const PKG_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const DIST_INDEX = join(PKG_ROOT, 'dist', 'index.js');

describe('think supersession and think expand are removed (AGT-2857 AC1)', () => {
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
    prog.addCommand(supersessionCommand);
    prog.addCommand(expandCommand);
    await prog.parseAsync(['node', 'think', ...args]);
    return {
      stderr: stderrSpy.mock.calls.flat().join(''),
      stdout: stdoutSpy.mock.calls.flat().join(''),
    };
  }

  // The old subcommands and flags still reach the pointer.
  for (const args of [
    ['supersession'],
    ['supersession', 'list', '--proposed'],
    ['supersession', 'show', 'abc123'],
    ['supersession', 'revert', 'abc123'],
    ['supersession', 'apply', '--all'],
    ['supersession', 'discard', 'abc123'],
    ['expand'],
    ['expand', 'abc123', '--json'],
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

describe.skipIf(!existsSync(DIST_INDEX))('think --help no longer lists supersession or expand (AGT-2857)', () => {
  it('the commands are hidden', () => {
    const thinkHome = mkdtempSync(join(tmpdir(), 'think-agt2857-'));
    try {
      const r = spawnSync(process.execPath, [DIST_INDEX, '--help'], {
        env: { ...process.env, THINK_HOME: thinkHome, NO_COLOR: '1' },
        encoding: 'utf-8',
        timeout: 30_000,
      });
      expect(r.stdout).not.toMatch(/^\s+(supersession|expand)(\s|$)/m);
    } finally {
      rmSync(thinkHome, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * AGT-2854 — think 4.0 removed compaction: its queue, model call, command and
 * doctor check. `think compaction` stays registered hidden (the
 * removed-commands pointer pattern, AGT-1325) so an upgrading user sees one
 * line saying it was removed, not commander's generic "unknown command".
 *
 * In-process against the exported command object, like
 * engram-tier-removed.test.ts, so the one-stderr-line assertion is not
 * corrupted by the built CLI's SQLite ExperimentalWarning.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { compactionCommand } from '../../src/commands/removed-commands.js';
import {
  ALL_OPERATIONS,
  OPERATION_DEFAULT_MODELS,
  resetOperationKeyWarnings,
  resolveRegistry,
  selectProviderName,
  OP_SUMMARY,
} from '../../src/lib/llm/router.js';
import { doctorChecks } from '../../src/lib/doctor/registry.js';

const PKG_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const DIST_INDEX = join(PKG_ROOT, 'dist', 'index.js');

describe('think compaction is removed (AGT-2854 AC2)', () => {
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
    prog.addCommand(compactionCommand);
    await prog.parseAsync(['node', 'think', ...args]);
    return {
      stderr: stderrSpy.mock.calls.flat().join(''),
      stdout: stdoutSpy.mock.calls.flat().join(''),
    };
  }

  // The old subcommands and flags still reach the pointer.
  for (const args of [
    ['compaction'],
    ['compaction', 'retry', '--reason', 'content-fault', '--dry-run'],
    ['compaction', 'backfill', '--limit', '200', '--no-apply-supersedes'],
  ]) {
    it(`think ${args.join(' ')} prints one line saying it was removed in 4.0 and exits non-zero`, async () => {
      const { stderr, stdout } = await run(args);

      expect(process.exitCode).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toContain('think compaction was removed in 4.0');
      expect(stderr).not.toMatch(/unknown (command|option)/i);
      expect(stderr.trimEnd().split('\n')).toHaveLength(1);
    });
  }
});

describe('nothing routes or checks compaction any more (AGT-2854 AC3/AC4)', () => {
  it('the model-routing table has no compaction model, and compaction is not a live operation', () => {
    expect(Object.keys(OPERATION_DEFAULT_MODELS)).not.toContain('compaction');
    expect(ALL_OPERATIONS as readonly string[]).not.toContain('compaction');
  });

  it('a config routing compaction gets a retired note, not an unknown-operation warning, and routes nothing (AGT-2858 AC4)', () => {
    resetOperationKeyWarnings();
    const llm = {
      providers: { claude: { kind: 'anthropic' as const }, qwen: { kind: 'openai' as const, endpoint: 'http://127.0.0.1:8000/v1', model: 'q' } },
      default: 'claude',
      operations: { compaction: 'qwen' },
    };
    const warnings: string[] = [];
    const chosen = selectProviderName(OP_SUMMARY, llm, resolveRegistry(llm), (m) => warnings.push(m));
    expect(chosen).toBe('claude');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"compaction" was retired in think 4.0');
    expect(warnings[0]).not.toMatch(/not a known operation/);
  });

  it('think doctor has no compaction backlog check', () => {
    expect(doctorChecks().map((check) => check.id).join(' ')).not.toMatch(/compaction/i);
  });
});

describe.skipIf(!existsSync(DIST_INDEX))('think --help no longer lists compaction (AGT-2854)', () => {
  it('the command is hidden', () => {
    const thinkHome = mkdtempSync(join(tmpdir(), 'think-agt2854-'));
    try {
      const r = spawnSync(process.execPath, [DIST_INDEX, '--help'], {
        env: { ...process.env, THINK_HOME: thinkHome, NO_COLOR: '1' },
        encoding: 'utf-8',
        timeout: 30_000,
      });
      expect(r.stdout).not.toMatch(/^\s+compaction(\s|$)/m);
    } finally {
      rmSync(thinkHome, { recursive: true, force: true });
    }
  }, 30_000);
});

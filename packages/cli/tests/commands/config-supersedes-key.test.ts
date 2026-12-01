/**
 * `think config set/get compaction.supersedes`.
 *
 * 3.11.0 added the setting but `think config set` rejected it with "Unknown
 * config key", so the only way to set it was to hand-edit config.json.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { configCommand } from '../../src/commands/config-cmd.js';
import { getConfig, getConfigDir, saveConfig, type Config } from '../../src/lib/config.js';
import { resolveSupersedesMode, SUPERSEDES_MODES } from '../../src/lib/compaction-config.js';

describe('think config set/get: compaction.supersedes', () => {
  let originalHome: string | undefined;
  let tmpHome: string;
  let logs: string[];

  beforeEach(() => {
    originalHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-supersedes-key-test-'));
    process.env.THINK_HOME = tmpHome;
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { logs.push(String(line)); });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const run = (...args: string[]) =>
    new Command().addCommand(configCommand).parseAsync(['node', 'think', 'config', ...args]);
  const persisted = () =>
    JSON.parse(readFileSync(join(getConfigDir(), 'config.json'), 'utf-8')) as Config;

  it.each([...SUPERSEDES_MODES])('sets %s, and compaction reads it back', async (mode) => {
    await run('set', 'compaction.supersedes', mode);
    expect(persisted().compaction?.supersedes).toBe(mode);
    expect(resolveSupersedesMode(getConfig().compaction)).toEqual({ mode, problems: [] });
    expect(logs.join('\n')).toContain(`compaction.supersedes = "${mode}"`);
  });

  it('keeps the other compaction settings already in the file', async () => {
    saveConfig({ compaction: { enabled: true, startupBackfill: 'own' } } as Config);
    await run('set', 'compaction.supersedes', 'off');
    expect(persisted().compaction).toEqual({ enabled: true, startupBackfill: 'own', supersedes: 'off' });
  });

  it('refuses a value that is not a mode, names the allowed ones, and writes nothing', async () => {
    saveConfig({ compaction: { supersedes: 'hold' } } as Config);
    await expect(run('set', 'compaction.supersedes', 'none')).rejects.toThrow('process.exit(1)');
    const out = logs.join('\n');
    expect(out).toContain('Invalid value for compaction.supersedes: "none"');
    expect(out).toContain('Allowed values: apply, hold, off');
    expect(persisted().compaction?.supersedes).toBe('hold');
  });

  it('get prints the value, and says when it is not set', async () => {
    await run('get', 'compaction.supersedes');
    expect(logs.join('\n')).toContain('compaction.supersedes is not set');
    await run('set', 'compaction.supersedes', 'off');
    logs.length = 0;
    await run('get', 'compaction.supersedes');
    expect(logs.join('\n')).toContain('"off"');
  });
});

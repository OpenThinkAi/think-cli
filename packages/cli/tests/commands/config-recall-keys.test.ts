/**
 * `think config set recall.recencyDecay`: the command `think recall --help`
 * gives for turning recency weighting off. Also the tag and hook settings.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import * as gitModule from '../../src/lib/git.js';
import { configCommand } from '../../src/commands/config-cmd.js';
import { getConfig, getConfigDir, saveConfig, type Config } from '../../src/lib/config.js';

describe('think config: recall.recencyDecay', () => {
  let savedHome: string | undefined;
  let tmpHome: string;
  let logs: string[];

  beforeEach(() => {
    savedHome = process.env.THINK_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'think-recall-config-'));
    process.env.THINK_HOME = tmpHome;
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { logs.push(String(line)); });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.THINK_HOME;
    else process.env.THINK_HOME = savedHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  const run = (...args: string[]) =>
    new Command().addCommand(configCommand).parseAsync(['node', 'think', 'config', ...args]);
  const persisted = () =>
    JSON.parse(readFileSync(join(getConfigDir(), 'config.json'), 'utf-8')) as Config;

  it.each([['0', 0], ['0.1', 0.1]])('set %s stores a number, keeps the other recall settings, and get reads it', async (value, stored) => {
    saveConfig({ ...getConfig(), recall: { contextBoost: 0.2 } });
    await run('set', 'recall.recencyDecay', value);
    expect(persisted().recall).toEqual({ contextBoost: 0.2, recencyDecay: stored });
    logs.length = 0;
    await run('get', 'recall.recencyDecay');
    expect(logs).toEqual([String(stored)]);
  });

  it.each([
    ['-0.1', 'a number, 0 or more'],
    ['off', 'a number'],
    ['', 'a number'],
  ])('refuses %j and writes nothing', async (value, must) => {
    saveConfig({ ...getConfig(), recall: { recencyDecay: 0.05 } });
    await expect(run('set', 'recall.recencyDecay', '--', value)).rejects.toThrow('process.exit(1)');
    expect(logs.join('\n')).toContain(`must be ${must} (got`);
    expect(persisted().recall).toEqual({ recencyDecay: 0.05 });
  });

  it('recall.cortexes takes names separated by commas, says which are not here, and "all" clears it', async () => {
    vi.spyOn(gitModule, 'listLocalBranches').mockReturnValue(['writing']);
    await run('set', 'recall.cortexes', 'memories, writing');
    expect(persisted().recall).toEqual({ cortexes: ['memories', 'writing'] });
    expect(logs.join('\n')).toContain('there is no cortex "memories" on this machine');
    expect(logs.join('\n')).not.toContain('no cortex "writing"');
    await run('set', 'recall.cortexes', 'all');
    expect(persisted().recall).toEqual({ cortexes: [] });
  });

  it.each(['', ' , ', '../etc'])('recall.cortexes refuses %j', async (value) => {
    await expect(run('set', 'recall.cortexes', value)).rejects.toThrow('process.exit(1)');
    expect(logs.join('\n')).toContain('must be cortex names separated by commas');
  });

  it.each([
    ['recall.tagRescue', 'true', true],
    ['recall.tagRescue', 'false', false],
    ['hook.mode', 'prompt', 'prompt'],
    ['hook.mode', 'tags', 'tags'],
    ['hook.minScore', '0.7', 0.7],
    ['hook.minScore', '-1', -1],
    ['hook.minScore', '2', 2],
  ])('%s takes %s, and get reads it', async (key, value, stored) => {
    await run('set', key, '--', value);
    const [section, name] = key.split('.');
    expect((persisted() as unknown as Record<string, Record<string, unknown>>)[section][name]).toBe(stored);
    logs.length = 0;
    await run('get', key);
    expect(logs).toEqual([JSON.stringify(stored)]);
  });

  it.each([
    ['recall.tagRescue', '1', 'must be "true" or "false"'],
    ['hook.mode', 'message', 'Allowed values: tags, prompt'],
    ['hook.minScore', '2.1', 'must be a number from -1 to 2'],
    ['hook.minScore', '-1.1', 'must be a number from -1 to 2'],
    ['hook.minScore', 'high', 'must be a number'],
  ])('%s refuses %s and writes nothing', async (key, value, words) => {
    saveConfig(getConfig());
    const before = persisted();
    await expect(run('set', key, '--', value)).rejects.toThrow('process.exit(1)');
    expect(logs.join('\n')).toContain(words);
    expect(persisted()).toEqual(before);
  });
});

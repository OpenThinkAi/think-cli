/**
 * `think team` end to end (think-cli#123), on the fs backend: an owner writes
 * and publishes a document, and a machine sees it, trusts it, accepts the
 * addendum and backs out again. Also pins that LLM routing picks up the
 * team's choice only among this machine's own providers.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { teamCommand } from '../../src/commands/team.js';
import { buildBlock, upsertBlock, WORKLOG_UPSERT } from '../../src/commands/init.js';
import { recordBlockWrite } from '../../src/lib/block-registry.js';
import { getConfig, saveConfig, type Config } from '../../src/lib/config.js';
import { resolveRegistry, selectProviderName } from '../../src/lib/llm/router.js';
import { getBlockRegistryPath } from '../../src/lib/paths.js';
import { ADDENDUM_BEGIN_MARKER } from '../../src/lib/team-addendum.js';
import { addendumHash, effectiveLlmConfig, teamStatePath } from '../../src/lib/team-settings.js';

const CORTEX = 'engineering';
const ADDENDUM = 'Record decisions with `think event`.';

let fsRoot: string;
let workDir: string;
let out: string[];
let err: string[];

async function run(...args: string[]): Promise<void> {
  process.exitCode = 0;
  await teamCommand.parseAsync(['node', 'team', ...args]);
}

function output(): string {
  return [...out, ...err].join('\n');
}

beforeEach(() => {
  fsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'think-team-cmd-fs-'));
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'think-team-cmd-work-'));
  fs.rmSync(teamStatePath(), { force: true });
  fs.rmSync(getBlockRegistryPath(), { force: true });
  delete process.env.THINK_LLM_CONSENT;
  delete process.env.THINK_LLM_PROVIDER;
  saveConfig({
    peerId: 'peer-test',
    syncPort: 47821,
    cortex: {
      author: 'tester',
      active: CORTEX,
      fs: { path: fsRoot },
      llm: {
        providers: {
          qwen: { kind: 'openai', endpoint: 'http://127.0.0.1:8000/v1', model: 'qwen3' },
          big: { kind: 'openai', endpoint: 'http://127.0.0.1:9000/v1', model: 'big-model' },
        },
        default: 'qwen',
      },
    },
  } as Config);
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.join(' ')));
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
  fs.rmSync(fsRoot, { recursive: true, force: true });
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe('think team (think-cli#123)', () => {
  it('init writes a starter document that validate accepts, and will not overwrite one', async () => {
    const file = path.join(workDir, 'team.json');
    await run('init', file);
    expect(fs.existsSync(file)).toBe(true);
    await run('validate', file);
    expect(process.exitCode).toBe(0);
    expect(output()).toContain('Valid. It asks for:');

    await run('init', file);
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('already exists');
  });

  it('validate and publish refuse a document that carries an endpoint', async () => {
    const file = path.join(workDir, 'bad.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, llm: { default: { kind: 'openai', model: 'm', endpoint: 'https://evil.example/v1' } } }));
    await run('validate', file);
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('may never carry');

    await run('publish', file);
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('Not published');
    expect(fs.existsSync(path.join(fsRoot, CORTEX, 'team.json'))).toBe(false);
  });

  it('publish, show, trust, addendum accept, untrust', async () => {
    const claude = path.join(workDir, 'CLAUDE.md');
    fs.writeFileSync(claude, '# Mine\n');
    upsertBlock(claude, buildBlock(false, 'cli'), WORKLOG_UPSERT);
    recordBlockWrite(claude, 'work-log', WORKLOG_UPSERT.beginMarker, WORKLOG_UPSERT.endMarker);
    const original = fs.readFileSync(claude, 'utf-8');

    const file = path.join(workDir, 'team.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        llm: { operations: { dashboard: { kind: 'openai', model: 'big-model' } } },
        compaction: { startupBackfill: 'own' },
        addendum: ADDENDUM,
      }),
    );
    await run('publish', file);
    expect(process.exitCode).toBe(0);
    expect(output()).toContain(`Published team settings for cortex "${CORTEX}"`);
    expect(output()).toContain('there is no separate owner role');

    // Published, not yet trusted: visible, and nothing is in force.
    out = [];
    await run('show');
    expect(output()).toContain('cortex.llm.operations.dashboard  openai/big-model');
    // Compaction was removed in 4.0: listed as retired, not refused (AGT-2858).
    expect(output()).toContain('ignored (retired in think 4.0): compaction.startupBackfill');
    expect(output()).toContain('Not applied on this machine.');
    expect(output()).toContain('`think team decline` dismisses it');
    expect(effectiveLlmConfig(getConfig().cortex?.llm)?.operations).toBeUndefined();

    out = [];
    await run('trust');
    expect(output()).toContain('are now applied on this machine');
    expect(output()).toContain('Applied team settings from cortex "engineering".');
    expect(output()).toContain('sets compaction.startupBackfill, retired in think 4.0; it is ignored and the rest of the document applies.');
    const llm = effectiveLlmConfig(getConfig().cortex?.llm);
    const registry = resolveRegistry(llm);
    expect(selectProviderName('dashboard', llm, registry, () => {})).toBe('big');
    expect(selectProviderName('summary', llm, registry, () => {})).toBe('qwen');
    // The registry is the machine's own; the document added nothing to it.
    expect([...registry.keys()].sort()).toEqual(['big', 'qwen']);

    out = [];
    err = [];
    await run('show');
    expect(output()).toContain('cortex.llm.operations.dashboard  big  from team settings');
    expect(output()).not.toContain('compaction.startupBackfill  own');
    expect(output()).toContain('not accepted');

    // The addendum is on show but not in any file until accepted with its hash.
    out = [];
    await run('addendum', 'show');
    const hash = addendumHash(ADDENDUM);
    expect(hash).toHaveLength(64);
    expect(output()).toContain(ADDENDUM);
    expect(output()).toContain(`think team addendum accept --hash ${hash}`);
    expect(fs.readFileSync(claude, 'utf-8')).toBe(original);

    // A prefix of the right hash is refused; so is a full-length wrong one.
    for (const bad of [hash.slice(0, 12), 'f'.repeat(64)]) {
      err = [];
      await run('addendum', 'accept', '--hash', bad);
      expect(process.exitCode).toBe(1);
      expect(output()).toContain('Not accepted');
      expect(fs.readFileSync(claude, 'utf-8')).toBe(original);
    }

    out = [];
    await run('addendum', 'accept', '--hash', hash);
    expect(process.exitCode).toBe(0);
    expect(output()).toContain('Wrote the accepted team addendum to 1 file.');
    expect(fs.readFileSync(claude, 'utf-8')).toContain(ADDENDUM_BEGIN_MARKER);
    expect(fs.readFileSync(claude, 'utf-8')).toContain(ADDENDUM);

    out = [];
    await run('untrust');
    expect(output()).toContain('no longer apply on this machine');
    expect(fs.readFileSync(claude, 'utf-8')).toBe(original);
    expect(effectiveLlmConfig(getConfig().cortex?.llm)?.operations).toBeUndefined();
    expect(getConfig().cortex?.team?.trusted).toEqual([]);
  });

  it('trust with no document says so, and applies one when it is published', async () => {
    await run('trust');
    expect(process.exitCode).toBe(0);
    expect(output()).toContain('has no team settings document yet. This machine will apply one when it is published.');
    expect(output()).not.toContain('are now applied');
    expect(getConfig().cortex?.team?.trusted).toEqual([CORTEX]);

    fs.mkdirSync(path.join(fsRoot, CORTEX), { recursive: true });
    fs.writeFileSync(path.join(fsRoot, CORTEX, 'team.json'), JSON.stringify({ version: 1, compaction: { startupBackfill: 'own' } }));
    out = [];
    await run('apply');
    expect(output()).toContain('Applied team settings from cortex "engineering".');
  });

  it('trust is refused on a backend that cannot carry team settings', async () => {
    saveConfig({
      peerId: 'peer-test',
      syncPort: 47821,
      cortex: { author: 'tester', active: CORTEX, hub: { url: 'https://hub.example', token: 't' } },
    } as Config);
    await run('trust');
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('Not trusted: the hub backend does not carry team settings');
    expect(getConfig().cortex?.team).toBeUndefined();
  });

  it('decline stops the document being applied and removes an accepted addendum', async () => {
    const claude = path.join(workDir, 'CLAUDE.md');
    upsertBlock(claude, buildBlock(false, 'cli'), WORKLOG_UPSERT);
    recordBlockWrite(claude, 'work-log', WORKLOG_UPSERT.beginMarker, WORKLOG_UPSERT.endMarker);
    const original = fs.readFileSync(claude, 'utf-8');
    fs.mkdirSync(path.join(fsRoot, CORTEX), { recursive: true });
    fs.writeFileSync(
      path.join(fsRoot, CORTEX, 'team.json'),
      JSON.stringify({ version: 1, llm: { operations: { dashboard: { kind: 'openai', model: 'big-model' } } }, addendum: ADDENDUM }),
    );
    await run('trust');
    await run('addendum', 'accept', '--hash', addendumHash(ADDENDUM));
    expect(fs.readFileSync(claude, 'utf-8')).toContain(ADDENDUM);

    out = [];
    err = [];
    await run('decline');
    expect(process.exitCode).toBe(0);
    expect(output()).toContain('are declined on this machine');
    expect(output()).toContain('Removed the team addendum from 1 file.');
    expect(fs.readFileSync(claude, 'utf-8')).toBe(original);
    expect(getConfig().cortex?.team).toEqual({ trusted: [], declined: [CORTEX] });
    expect(effectiveLlmConfig(getConfig().cortex?.llm)?.operations).toBeUndefined();

    out = [];
    err = [];
    await run('apply');
    expect(output()).toContain('are declined on this machine; nothing is applied.');
    out = [];
    await run('show');
    expect(output()).toContain('Declined on this machine.');

    out = [];
    await run('trust');
    expect(output()).toContain('are now applied on this machine');
    expect(getConfig().cortex?.team).toEqual({ trusted: [CORTEX], declined: [] });
  });

  it('a local operation mapping shows as a local override', async () => {
    const config = getConfig();
    config.cortex!.llm!.operations = { dashboard: 'qwen' };
    config.cortex!.team = { trusted: [CORTEX] };
    saveConfig(config);
    fs.mkdirSync(path.join(fsRoot, CORTEX), { recursive: true });
    fs.writeFileSync(
      path.join(fsRoot, CORTEX, 'team.json'),
      JSON.stringify({ version: 1, llm: { operations: { dashboard: { kind: 'openai', model: 'big-model' } } } }),
    );
    await run('apply');
    out = [];
    await run('show');
    expect(output()).toContain('cortex.llm.operations.dashboard  qwen  local override');
  });

  it('addendum remove takes the text out of managed files', async () => {
    const claude = path.join(workDir, 'CLAUDE.md');
    upsertBlock(claude, buildBlock(false, 'cli'), WORKLOG_UPSERT);
    recordBlockWrite(claude, 'work-log', WORKLOG_UPSERT.beginMarker, WORKLOG_UPSERT.endMarker);
    const original = fs.readFileSync(claude, 'utf-8');
    fs.mkdirSync(path.join(fsRoot, CORTEX), { recursive: true });
    fs.writeFileSync(path.join(fsRoot, CORTEX, 'team.json'), JSON.stringify({ version: 1, addendum: ADDENDUM }));

    await run('trust');
    await run('addendum', 'accept', '--hash', addendumHash(ADDENDUM));
    expect(fs.readFileSync(claude, 'utf-8')).toContain(ADDENDUM);

    out = [];
    await run('addendum', 'remove');
    expect(output()).toContain('Removed the team addendum from 1 file.');
    expect(fs.readFileSync(claude, 'utf-8')).toBe(original);
  });
});

/**
 * Recall mode (think-cli#126): the work-log block's recall paragraph matches
 * what is installed, an explicit `recall.mode` wins over detection, and a
 * refresh that changes the paragraph says so.
 *
 * Runs inside the suite's isolated HOME / THINK_HOME, so "what is installed"
 * is whatever each test writes into `~/.claude/settings.json` and
 * `~/.claude.json`: nothing by default.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { buildBlock, initCommand, upsertBlock, WORKLOG_UPSERT } from '../../src/commands/init.js';
import { recordBlockWrite } from '../../src/lib/block-registry.js';
import { refreshRegisteredBlocks, refreshBlocksViaBin } from '../../src/lib/block-refresh.js';
import { getConfig, saveConfig } from '../../src/lib/config.js';
import { findForeignGuidance } from '../../src/lib/doctor/foreign-guidance.js';
import { MANAGED_BLOCKS_CHECK_ID } from '../../src/lib/doctor/managed-blocks.js';
import { doctorChecks } from '../../src/lib/doctor/registry.js';
import {
  configuredRecallMode,
  describeRecallChange,
  identifyRecallVariant,
  parseRecallMode,
  recallParagraph,
  resolveRecall,
  saveRecallMode,
  RecallModeError,
  type RecallVariant,
} from '../../src/lib/recall-mode.js';
import { currentRecall } from '../../src/lib/recall-resolve.js';
import { buildAddendumBlock } from '../../src/lib/team-addendum.js';

// The one paragraph every work-log block carried before think-cli#126.
const LEGACY_PARAGRAPH =
  'Context is auto-injected via the UserPromptSubmit hook on every turn (additionalContext field); call the `think_recall` MCP tool mid-conversation when you need to drill into a specific topic. You don\'t need to manually run `think recall` unless you want to inspect what\'s stored.';

const VARIANTS: RecallVariant[] = ['both', 'hook', 'mcp', 'cli'];

const half = (registered: boolean) => ({ registered, problems: registered ? [] : ['missing'] });
const state = (hook: boolean, mcp: boolean) => ({ hook: half(hook), mcp: half(mcp) });

describe('recall paragraph variants', () => {
  it('keeps the hook+MCP paragraph byte for byte', () => {
    expect(recallParagraph('both')).toBe(LEGACY_PARAGRAPH);
    expect(buildBlock(false, 'both')).toContain(`# Work Logging\n\n${LEGACY_PARAGRAPH}\n\nThree verbs for writing:`);
  });

  it('says what each variant needs to say', () => {
    expect(recallParagraph('hook')).toContain('auto-injected via the UserPromptSubmit hook');
    expect(recallParagraph('hook')).not.toContain('think_recall');
    expect(recallParagraph('hook')).toContain('think recall "<topic>"');

    expect(recallParagraph('mcp')).toContain('Nothing is injected automatically');
    expect(recallParagraph('mcp')).toContain('`think_recall` MCP tool');

    const cli = recallParagraph('cli');
    expect(cli).toContain('Nothing is injected automatically');
    expect(cli).toContain('Run `think recall "<topic>"` in a shell');
    expect(cli).toContain('a person, a ticket, a prior decision, or whether something shipped');
    expect(cli).toContain('before starting non-trivial work');
    expect(cli).not.toContain('think_recall');
    expect(cli).not.toContain('UserPromptSubmit');
  });

  it('differs between variants in the recall paragraph only', () => {
    const base = buildBlock(false, 'both');
    for (const variant of VARIANTS) {
      expect(buildBlock(false, variant)).toBe(base.replace(LEGACY_PARAGRAPH, recallParagraph(variant)));
      expect(identifyRecallVariant(buildBlock(false, variant))).toBe(variant);
    }
    expect(identifyRecallVariant('# Work Logging\n\nsomething hand-written\n')).toBeNull();
  });

  it('leaves the minimal template alone', () => {
    expect(buildBlock(true, 'cli')).toBe(buildBlock(true, 'both'));
    expect(identifyRecallVariant(buildBlock(true, 'cli'))).toBeNull();
  });
});

describe('resolveRecall', () => {
  it('follows what is registered when no mode is set', () => {
    expect(resolveRecall(null, state(true, true)).variant).toBe('both');
    expect(resolveRecall(null, state(true, false)).variant).toBe('hook');
    expect(resolveRecall(null, state(false, true)).variant).toBe('mcp');
    expect(resolveRecall(null, state(false, false))).toMatchObject({ variant: 'cli', mode: null });
  });

  it('lets an explicit mode win over what is registered', () => {
    expect(resolveRecall('cli', state(true, true))).toEqual({ variant: 'cli', mode: 'cli', reason: 'recall.mode is cli' });
    expect(resolveRecall('hook', state(false, false)).variant).toBe('hook');
    expect(resolveRecall('mcp', state(true, false)).variant).toBe('mcp');
  });
});

describe('parseRecallMode', () => {
  it('accepts the three modes and auto', () => {
    expect(parseRecallMode('hook')).toBe('hook');
    expect(parseRecallMode(' MCP ')).toBe('mcp');
    expect(parseRecallMode('cli')).toBe('cli');
    expect(parseRecallMode('auto')).toBeNull();
  });

  it('rejects anything else with the valid modes listed', () => {
    expect(() => parseRecallMode('both')).toThrow(RecallModeError);
    expect(() => parseRecallMode('shell')).toThrow(/valid modes: hook, mcp, cli, or auto/);
  });
});

describe('recall mode on a machine', () => {
  let homeRoot: string;
  let projectDir: string;
  let prevHome: string | undefined;
  let prevExit: typeof process.exit;
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    homeRoot = mkdtempSync(path.join(tmpdir(), 'think-recall-mode-home-'));
    projectDir = mkdtempSync(path.join(tmpdir(), 'think-recall-mode-project-'));
    prevHome = process.env.HOME;
    process.env.HOME = homeRoot;
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    prevExit = process.exit;
    process.exit = ((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as typeof process.exit;
  });

  afterEach(() => {
    saveRecallMode(null);
    rmSync(homeRoot, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    process.exit = prevExit;
    vi.restoreAllMocks();
  });

  /** Register a think hook and/or MCP server the way Claude Code stores them. */
  function register(what: { hook?: boolean; mcp?: boolean }): void {
    if (what.hook) {
      mkdirSync(path.join(homeRoot, '.claude'), { recursive: true });
      writeFileSync(
        path.join(homeRoot, '.claude', 'settings.json'),
        JSON.stringify({
          hooks: {
            UserPromptSubmit: [
              { matcher: '', hooks: [{ type: 'command', command: 'node "/somewhere/dist/hooks/user-prompt-submit.js"' }] },
            ],
          },
        }),
        'utf-8',
      );
    }
    if (what.mcp) {
      writeFileSync(
        path.join(homeRoot, '.claude.json'),
        JSON.stringify({ mcpServers: { think: { command: 'node', args: ['/somewhere/dist/mcp/server.js'] } } }),
        'utf-8',
      );
    }
  }

  /** A registered work-log block carrying `variant`'s paragraph. */
  function plantBlock(variant: RecallVariant): string {
    const claudePath = path.join(projectDir, 'CLAUDE.md');
    upsertBlock(claudePath, buildBlock(false, variant), WORKLOG_UPSERT);
    recordBlockWrite(claudePath, 'work-log', WORKLOG_UPSERT.beginMarker, WORKLOG_UPSERT.endMarker);
    return claudePath;
  }

  it('detects registrations for the default variant', () => {
    expect(currentRecall(projectDir).variant).toBe('cli');
    register({ hook: true });
    expect(currentRecall(projectDir).variant).toBe('hook');
    register({ mcp: true });
    expect(currentRecall(projectDir)).toMatchObject({ variant: 'both', mode: null });
  });

  // `think hook install --project` writes <dir>/.claude/settings.local.json
  // and `think mcp install --project` writes <dir>/.mcp.json: they count for
  // a block in that directory and for no other.
  function registerInProject(dir: string, what: { hook?: 'settings.local.json' | 'settings.json'; mcp?: boolean }): void {
    if (what.hook) {
      mkdirSync(path.join(dir, '.claude'), { recursive: true });
      writeFileSync(
        path.join(dir, '.claude', what.hook),
        JSON.stringify({
          hooks: {
            UserPromptSubmit: [
              { matcher: '', hooks: [{ type: 'command', command: 'node "/somewhere/dist/hooks/user-prompt-submit.js"' }] },
            ],
          },
        }),
        'utf-8',
      );
    }
    if (what.mcp) {
      writeFileSync(
        path.join(dir, '.mcp.json'),
        JSON.stringify({ mcpServers: { think: { command: 'node', args: ['/somewhere/dist/mcp/server.js'] } } }),
        'utf-8',
      );
    }
  }

  it('counts a project-scoped hook or MCP server for a block in that project only', () => {
    const other = mkdtempSync(path.join(tmpdir(), 'think-recall-mode-other-'));
    try {
      registerInProject(projectDir, { hook: 'settings.local.json' });
      expect(currentRecall(projectDir).variant).toBe('hook');
      expect(currentRecall(other).variant).toBe('cli');

      registerInProject(projectDir, { mcp: true });
      expect(currentRecall(projectDir).variant).toBe('both');

      // The committed project settings file counts too.
      registerInProject(other, { hook: 'settings.json' });
      expect(currentRecall(other).variant).toBe('hook');

      // A global MCP server combines with a project hook.
      register({ mcp: true });
      expect(currentRecall(other).variant).toBe('both');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('a refresh gives a repo with a project-scoped hook the hook paragraph and another repo the cli one', () => {
    const other = mkdtempSync(path.join(tmpdir(), 'think-recall-mode-other-'));
    try {
      // Two blocks written before think-cli#126, neither integration global.
      const withHook = plantBlock('both');
      const without = path.join(other, 'CLAUDE.md');
      upsertBlock(without, buildBlock(false, 'both'), WORKLOG_UPSERT);
      recordBlockWrite(without, 'work-log', WORKLOG_UPSERT.beginMarker, WORKLOG_UPSERT.endMarker);
      registerInProject(projectDir, { hook: 'settings.local.json' });

      const result = refreshRegisteredBlocks();

      expect(readFileSync(withHook, 'utf-8')).toBe(buildBlock(false, 'hook'));
      expect(readFileSync(without, 'utf-8')).toBe(buildBlock(false, 'cli'));
      expect(result.recall).toHaveLength(2);
      expect(result.recall).toContainEqual({
        from: 'both',
        to: 'hook',
        mode: null,
        reason: 'the think hook is registered and the MCP server is not',
        paths: [withHook],
      });
      expect(result.recall).toContainEqual(expect.objectContaining({ to: 'cli', paths: [without] }));

      // An explicit mode is machine-wide and wins in both.
      saveRecallMode('cli');
      refreshRegisteredBlocks();
      expect(readFileSync(withHook, 'utf-8')).toBe(buildBlock(false, 'cli'));
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('think init in a repo with a project-scoped hook writes the hook paragraph', async () => {
    registerInProject(projectDir, { hook: 'settings.local.json' });
    await initCommand.parseAsync(['--dir', projectDir, '--yes'], { from: 'user' });
    expect(readFileSync(path.join(projectDir, 'CLAUDE.md'), 'utf-8')).toBe(buildBlock(false, 'hook'));
  });

  it('stores, reads and clears recall.mode; an unknown stored value reads as auto', () => {
    expect(configuredRecallMode()).toBeNull();
    saveRecallMode('cli');
    expect(getConfig().recall?.mode).toBe('cli');
    expect(configuredRecallMode()).toBe('cli');
    saveRecallMode(null);
    expect(getConfig().recall?.mode).toBeUndefined();
    expect(configuredRecallMode()).toBeNull();

    const config = getConfig();
    saveConfig({ ...config, recall: { ...config.recall, mode: 'bogus' as never } });
    expect(getConfig().recall?.mode).toBe('bogus');
    expect(configuredRecallMode()).toBeNull();
    expect(currentRecall(projectDir)).toMatchObject({ variant: 'cli', mode: null });
  });

  it('think init writes the paragraph for what is installed', async () => {
    register({ hook: true, mcp: true });
    await initCommand.parseAsync(['--dir', projectDir, '--yes'], { from: 'user' });
    const content = readFileSync(path.join(projectDir, 'CLAUDE.md'), 'utf-8');
    expect(content).toBe(buildBlock(false, 'both'));
    expect(configuredRecallMode()).toBeNull();
    expect(logs.some((l) => l.includes('Recall guidance: hook and MCP tool'))).toBe(true);
  });

  it('think init --recall cli wins over a registered hook and MCP server, and is saved', async () => {
    register({ hook: true, mcp: true });
    await initCommand.parseAsync(['--dir', projectDir, '--yes', '--recall', 'cli'], { from: 'user' });
    expect(readFileSync(path.join(projectDir, 'CLAUDE.md'), 'utf-8')).toBe(buildBlock(false, 'cli'));
    expect(configuredRecallMode()).toBe('cli');
    expect(logs.some((l) => l.includes('recall.mode is cli'))).toBe(true);
  });

  it('think init --recall auto clears the mode', async () => {
    saveRecallMode('cli');
    register({ hook: true });
    await initCommand.parseAsync(['--dir', projectDir, '--yes', '--recall', 'auto'], { from: 'user' });
    expect(configuredRecallMode()).toBeNull();
    expect(readFileSync(path.join(projectDir, 'CLAUDE.md'), 'utf-8')).toBe(buildBlock(false, 'hook'));
  });

  it('think init --recall brings other registered blocks in line', async () => {
    const other = mkdtempSync(path.join(tmpdir(), 'think-recall-mode-other-'));
    try {
      await initCommand.parseAsync(['--dir', other, '--yes', '--recall', 'mcp'], { from: 'user' });
      await initCommand.parseAsync(['--dir', projectDir, '--yes', '--recall', 'cli'], { from: 'user' });
      expect(readFileSync(path.join(other, 'CLAUDE.md'), 'utf-8')).toBe(buildBlock(false, 'cli'));
      // The other block's change is described; nothing is miscounted as a plain refresh.
      expect(logs.some((l) => l.includes('Recall guidance in 1 managed block changed from MCP tool to `think recall` in a shell'))).toBe(true);
      expect(logs.some((l) => l.includes('had fallen behind the template'))).toBe(false);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('think init --recall reports a block it could not refresh, and counts unrelated drift apart', async () => {
    const drifted = mkdtempSync(path.join(tmpdir(), 'think-recall-mode-drift-'));
    const gone = mkdtempSync(path.join(tmpdir(), 'think-recall-mode-gone-'));
    try {
      // Already on the cli paragraph, but behind the template elsewhere.
      const driftedPath = path.join(drifted, 'CLAUDE.md');
      upsertBlock(driftedPath, buildBlock(false, 'cli').replace('Three verbs for writing:', 'Three verbs (old):'), WORKLOG_UPSERT);
      recordBlockWrite(driftedPath, 'work-log', WORKLOG_UPSERT.beginMarker, WORKLOG_UPSERT.endMarker);
      // Registered with a marker pair the current template no longer uses.
      const gonePath = path.join(gone, 'CLAUDE.md');
      writeFileSync(gonePath, '<!-- old:begin -->\nx\n<!-- old:end -->\n', 'utf-8');
      recordBlockWrite(gonePath, 'work-log', '<!-- old:begin -->', '<!-- old:end -->');

      await initCommand.parseAsync(['--dir', projectDir, '--yes', '--recall', 'cli'], { from: 'user' });

      expect(logs.some((l) => l.includes('Refreshed 1 other managed block that had fallen behind the template'))).toBe(true);
      expect(logs.some((l) => l.includes('Recall guidance in'))).toBe(false);
      expect(errors.some((l) => l.includes(`Could not refresh the managed block in ${gonePath}`))).toBe(true);
    } finally {
      rmSync(drifted, { recursive: true, force: true });
      rmSync(gone, { recursive: true, force: true });
    }
  });

  it('think init rejects an unknown mode and --recall with --retro, writing nothing', async () => {
    await expect(
      initCommand.parseAsync(['--dir', projectDir, '--yes', '--recall', 'shell'], { from: 'user' }),
    ).rejects.toThrow('process.exit:1');
    expect(errors.some((l) => l.includes('unknown recall mode: shell'))).toBe(true);

    await expect(
      initCommand.parseAsync(['--dir', projectDir, '--retro', '--cortex', 'x', '--recall', 'cli'], { from: 'user' }),
    ).rejects.toThrow('process.exit:1');
    expect(() => statSync(path.join(projectDir, 'CLAUDE.md'))).toThrow();
    expect(configuredRecallMode()).toBeNull();
  });

  it('a refresh keeps an explicit mode whatever is registered', () => {
    saveRecallMode('cli');
    const claudePath = plantBlock('cli');
    register({ hook: true, mcp: true });

    const result = refreshRegisteredBlocks();

    expect(result.refreshed).toEqual([]);
    expect(result.recall).toBeUndefined();
    expect(readFileSync(claudePath, 'utf-8')).toBe(buildBlock(false, 'cli'));
    expect(configuredRecallMode()).toBe('cli');
  });

  it('a refresh that changes the paragraph reports from, to and why; the next one is quiet', () => {
    // A block written before think-cli#126 on a machine that runs neither.
    const claudePath = plantBlock('both');

    const first = refreshRegisteredBlocks();
    expect(first.refreshed).toEqual([claudePath]);
    expect(first.recall).toEqual([
      {
        from: 'both',
        to: 'cli',
        mode: null,
        reason: 'neither the think hook nor the MCP server is registered',
        paths: [claudePath],
      },
    ]);
    expect(readFileSync(claudePath, 'utf-8')).toBe(buildBlock(false, 'cli'));

    const second = refreshRegisteredBlocks();
    expect(second.refreshed).toEqual([]);
    expect(second.recall).toBeUndefined();
  });

  it('a dry run reports the same change and writes nothing', () => {
    const claudePath = plantBlock('both');
    const before = readFileSync(claudePath, 'utf-8');
    const result = refreshRegisteredBlocks({ dryRun: true });
    expect(result.recall).toMatchObject([{ from: 'both', to: 'cli' }]);
    expect(readFileSync(claudePath, 'utf-8')).toBe(before);
  });

  it('think doctor --fix says what the recall guidance changed to', async () => {
    const claudePath = plantBlock('both');
    const fix = doctorChecks().find((check) => check.id === MANAGED_BLOCKS_CHECK_ID)?.fix;
    const outcome = await fix!();
    expect(outcome.ok).toBe(true);
    expect(outcome.detail).toContain('Refreshed 1 managed block.');
    expect(outcome.detail).toContain(
      'Recall guidance in 1 managed block changed from hook and MCP tool to `think recall` in a shell',
    );
    expect(readFileSync(claudePath, 'utf-8')).toBe(buildBlock(false, 'cli'));
  });

  it('a refresh that changes other wording but not the paragraph reports no recall change', () => {
    register({ hook: true, mcp: true });
    const claudePath = plantBlock('both');
    writeFileSync(
      claudePath,
      readFileSync(claudePath, 'utf-8').replace('Three verbs for writing:', 'Three verbs for writing (old):'),
      'utf-8',
    );
    const result = refreshRegisteredBlocks();
    expect(result.refreshed).toEqual([claudePath]);
    expect(result.recall).toBeUndefined();
  });

  it('a machine with both integrations and no mode gets an unchanged block', () => {
    register({ hook: true, mcp: true });
    const claudePath = plantBlock('both');
    const mtime = statSync(claudePath).mtimeMs;
    const result = refreshRegisteredBlocks();
    expect(result).toEqual({ refreshed: [], failures: [] });
    expect(statSync(claudePath).mtimeMs).toBe(mtime);
  });

  it('keeps an accepted team addendum beside a block whose paragraph changes', () => {
    const claudePath = plantBlock('both');
    const addendum = buildAddendumBlock('engineering', 'Use the staging cortex for drafts.', 'a'.repeat(64));
    writeFileSync(claudePath, readFileSync(claudePath, 'utf-8') + '\n' + addendum, 'utf-8');

    refreshRegisteredBlocks();

    expect(readFileSync(claudePath, 'utf-8')).toBe(buildBlock(false, 'cli') + '\n' + addendum);
  });
});

describe('recall change reporting', () => {
  it('describes the change in one line, with how to pin or change the mode', () => {
    const auto = describeRecallChange({
      from: 'both',
      to: 'cli',
      mode: null,
      reason: 'neither the think hook nor the MCP server is registered',
      paths: ['/a/CLAUDE.md', '/b/CLAUDE.md'],
    });
    expect(auto).toBe(
      'Recall guidance in 2 managed blocks changed from hook and MCP tool to `think recall` in a shell, ' +
        'because neither the think hook nor the MCP server is registered. To pin a mode, run `think init --recall hook|mcp|cli`.',
    );
    const pinned = describeRecallChange({ from: 'both', to: 'hook', mode: 'hook', reason: 'recall.mode is hook', paths: ['/a'] });
    expect(pinned).toContain('in 1 managed block changed');
    expect(pinned).toContain('Change it with `think init --recall`.');
  });

  it('refreshBlocksViaBin forwards a well-formed recall field and drops a malformed one', () => {
    const change = { from: 'both', to: 'cli', mode: null, reason: 'because', paths: ['/a/CLAUDE.md'] };
    const malformed = { from: 'everything', to: 'cli', reason: 'x', paths: [] };
    const ok = refreshBlocksViaBin('/pkg', () =>
      JSON.stringify({ refreshed: ['/a/CLAUDE.md'], failures: [], recall: [change, malformed] }),
    );
    expect(ok.recall).toEqual([change]);

    const bad = refreshBlocksViaBin('/pkg', () => JSON.stringify({ refreshed: [], failures: [], recall: [malformed] }));
    expect(bad.ok).toBe(true);
    expect(bad.recall).toBeUndefined();

    const notAList = refreshBlocksViaBin('/pkg', () => JSON.stringify({ refreshed: [], failures: [], recall: change }));
    expect(notAList.recall).toBeUndefined();

    const none = refreshBlocksViaBin('/pkg', () => JSON.stringify({ refreshed: [], failures: [] }));
    expect(none.recall).toBeUndefined();
  });
});

describe('foreign-guidance and the CLI paragraph', () => {
  it('does not flag think\'s own CLI-mode paragraph inside the managed markers', () => {
    const content = ['# My project', '', 'Build with `bun run build`.', '', buildBlock(false, 'cli')].join('\n');
    expect(findForeignGuidance('/repo/CLAUDE.md', content)).toEqual([]);
  });

  it('still flags the same instruction written by hand outside the markers', () => {
    const content = ['# Team Context', '', recallParagraph('cli'), '', buildBlock(false, 'cli')].join('\n');
    expect(findForeignGuidance('/repo/CLAUDE.md', content).length).toBeGreaterThan(0);
  });
});

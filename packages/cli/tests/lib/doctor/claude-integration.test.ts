/**
 * Unit tests for checkClaudeIntegration() — AGT-1308 AC1/AC5.
 *
 * Every path is injected, so this suite reads only temp files — never the
 * developer's real `~/.claude/settings.json` or `~/.claude.json` — and writes
 * nothing at all: the check is read-only and reports `fixable: false`, because
 * editing another tool's settings file is `think hook install`'s job.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkClaudeIntegration,
  inspectClaudeIntegration,
  projectIntegrationFiles,
  CLAUDE_INTEGRATION_CHECK_ID,
} from '../../../src/lib/doctor/claude-integration.js';
import type { RecallMode } from '../../../src/lib/recall-mode.js';

const HOOK = '/opt/npm/lib/node_modules/@openthink/think/dist/hooks/user-prompt-submit.js';
const MCP = '/opt/npm/lib/node_modules/@openthink/think/dist/mcp/server.js';

describe('checkClaudeIntegration (AGT-1308)', () => {
  let dir: string;
  let settingsPath: string;
  let mcpConfigPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'think-doctor-claude-'));
    settingsPath = join(dir, 'settings.json');
    mcpConfigPath = join(dir, '.claude.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeSettings(value: unknown): void {
    writeFileSync(settingsPath, JSON.stringify(value), 'utf-8');
  }

  function writeMcp(value: unknown): void {
    writeFileSync(mcpConfigPath, JSON.stringify(value), 'utf-8');
  }

  function check(recallMode: RecallMode | null = null) {
    return checkClaudeIntegration({
      settingsPath,
      mcpConfigPath,
      hookScriptPath: HOOK,
      mcpServerPath: MCP,
      recallMode,
    });
  }

  // AGT-2849: the compaction registration `think hook install` also writes.
  const COMPACT = [{ matcher: 'compact', hooks: [{ type: 'command', command: `node "${HOOK}"` }] }];

  function writeHealthy(): void {
    writeSettings({
      hooks: {
        UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: `node "${HOOK}"` }] }],
        SessionStart: COMPACT,
      },
    });
    writeMcp({ mcpServers: { think: { command: 'node', args: [MCP] } } });
  }

  it('passes when both entries point at the installed build', () => {
    writeHealthy();

    expect(check()).toEqual({
      id: CLAUDE_INTEGRATION_CHECK_ID,
      status: 'pass',
      detail: 'UserPromptSubmit hook and MCP entry both point at the installed build.',
      fixable: false,
    });
  });

  it('AC5: reporting writes nothing', () => {
    writeHealthy();
    const before = readdirSync(dir).sort();

    check();

    expect(readdirSync(dir).sort()).toEqual(before);
  });

  it('accepts the legacy flat hook shape', () => {
    writeSettings({ hooks: { UserPromptSubmit: [{ type: 'command', command: HOOK }], SessionStart: COMPACT } });
    writeMcp({ mcpServers: { think: { command: 'node', args: [MCP] } } });

    expect(check().status).toBe('pass');
  });

  it('AGT-2849: warns when the hook lacks its compaction registration', () => {
    writeSettings({
      hooks: {
        UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: `node "${HOOK}"` }] }],
        // Right script, wrong matcher: it would fire on every session start.
        SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: `node "${HOOK}"` }] }],
      },
    });
    writeMcp({ mcpServers: { think: { command: 'node', args: [MCP] } } });

    const result = check();
    expect(result.status).toBe('warn');
    expect(result.detail).toContain('not registered for context compaction');
    expect(result.detail).toContain('think hook install');
  });

  it('warns, unfixable, when the settings file is absent', () => {
    writeMcp({ mcpServers: { think: { command: 'node', args: [MCP] } } });

    const result = check();

    expect(result.status).toBe('warn');
    expect(result.fixable).toBe(false);
    expect(result.detail).toContain('no Claude settings file');
    expect(result.detail).toContain('think hook install');
  });

  it('warns when the hook points at another install prefix', () => {
    // The whole failure mode: right basename, wrong prefix. A basename match
    // would call this healthy.
    const stale = '/usr/local/lib/node_modules/@openthink/think/dist/hooks/user-prompt-submit.js';
    writeSettings({
      hooks: { UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: `node "${stale}"` }] }] },
    });
    writeMcp({ mcpServers: { think: { command: 'node', args: [MCP] } } });

    const result = check();

    expect(result.status).toBe('warn');
    expect(result.detail).toContain('points at another build');
    expect(result.detail).toContain(stale);
  });

  it('warns when no think hook is registered but other hooks are', () => {
    writeSettings({
      hooks: { UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: 'node "/other/tool.js"' }] }] },
    });
    writeMcp({ mcpServers: { think: { command: 'node', args: [MCP] } } });

    const result = check();

    expect(result.status).toBe('warn');
    expect(result.detail).toContain('no think UserPromptSubmit hook registered');
  });

  it('warns when the MCP entry is missing', () => {
    writeSettings({
      hooks: { UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: `node "${HOOK}"` }] }] },
    });
    writeMcp({ mcpServers: { other: { command: 'node', args: ['/other/server.js'] } } });

    const result = check();

    expect(result.status).toBe('warn');
    expect(result.detail).toContain('no `think` MCP server registered');
  });

  it('warns when the MCP entry points at another build', () => {
    writeSettings({
      hooks: { UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: `node "${HOOK}"` }] }] },
    });
    writeMcp({ mcpServers: { think: { command: 'node', args: ['/elsewhere/dist/mcp/server.js'] } } });

    const result = check();

    expect(result.status).toBe('warn');
    expect(result.detail).toContain('/elsewhere/dist/mcp/server.js');
  });

  it('reports an unparseable settings file distinctly from a missing one', () => {
    writeFileSync(settingsPath, '{ not json', 'utf-8');
    writeMcp({ mcpServers: { think: { command: 'node', args: [MCP] } } });

    const result = check();

    expect(result.status).toBe('warn');
    expect(result.detail).toContain('could not read');
  });

  it('reports both halves when both are wrong', () => {
    writeSettings({});
    writeMcp({});

    const result = check();

    expect(result.status).toBe('warn');
    expect(result.detail).toContain('UserPromptSubmit');
    expect(result.detail).toContain('MCP');
    // Auto mode points at the way out for a machine that runs neither on purpose.
    expect(result.detail).toContain('run `think init --recall cli` if this machine uses neither on purpose');
  });

  it('auto mode names the mode that matches the one integration that is registered', () => {
    writeSettings({
      hooks: { UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: `node "${HOOK}"` }] }] },
    });
    const hookOnly = check();
    expect(hookOnly.status).toBe('warn');
    expect(hookOnly.detail).toContain('run `think init --recall hook` if this machine uses only the hook on purpose');
    expect(hookOnly.detail).not.toContain('--recall cli');

    writeSettings({});
    writeMcp({ mcpServers: { think: { command: 'node', args: [MCP] } } });
    const mcpOnly = check();
    expect(mcpOnly.detail).toContain('run `think init --recall mcp` if this machine uses only the MCP server on purpose');
    expect(mcpOnly.detail).not.toContain('--recall cli');
  });

  it('auto mode suggests no mode when both are registered but one points at another build', () => {
    writeHealthy();
    writeMcp({ mcpServers: { think: { command: 'node', args: ['/old/dist/mcp/server.js'] } } });
    const result = check();
    expect(result.status).toBe('warn');
    expect(result.detail).not.toContain('think init --recall');
  });

  it('a project directory adds its own registrations; the machine check ignores them', () => {
    const project = join(dir, 'repo');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(
      join(project, '.claude', 'settings.local.json'),
      JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `node "${HOOK}"` }] }], SessionStart: COMPACT } }),
      'utf-8',
    );
    writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { think: { command: 'node', args: [MCP] } } }), 'utf-8');

    const base = { settingsPath, mcpConfigPath, hookScriptPath: HOOK, mcpServerPath: MCP };
    const machine = inspectClaudeIntegration(base);
    expect(machine.hook.registered).toBe(false);
    expect(machine.mcp.registered).toBe(false);

    const scoped = inspectClaudeIntegration({ ...base, projectDir: project });
    expect(scoped.hook).toEqual({ registered: true, problems: [] });
    expect(scoped.mcp).toEqual({ registered: true, problems: [] });

    expect(projectIntegrationFiles(project)).toEqual({
      settings: [join(project, '.claude', 'settings.local.json'), join(project, '.claude', 'settings.json')],
      mcp: [join(project, '.mcp.json')],
    });
  });

  // think-cli#126: which halves are required depends on the recall mode.
  describe('recall mode', () => {
    it('cli: passes with neither registered, and says the mode', () => {
      const result = check('cli');
      expect(result.status).toBe('pass');
      expect(result.detail).toContain('Recall mode is cli');
      expect(result.detail).not.toContain('Note:');
    });

    it('cli: passes with both registered, noting that the hook still injects', () => {
      writeHealthy();
      const result = check('cli');
      expect(result.status).toBe('pass');
      expect(result.detail).toContain('a think UserPromptSubmit hook is registered and still injects context');
      expect(result.detail).toContain('MCP server is registered');
    });

    it('hook: asks only for the hook', () => {
      writeSettings({
        hooks: { UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: `node "${HOOK}"` }] }], SessionStart: COMPACT },
      });
      const ok = check('hook');
      expect(ok.status).toBe('pass');
      expect(ok.detail).toContain('Recall mode is hook');

      writeSettings({});
      const missing = check('hook');
      expect(missing.status).toBe('warn');
      expect(missing.fixable).toBe(false);
      expect(missing.detail).toContain('Recall mode is hook, but no UserPromptSubmit hook registered');
      expect(missing.detail).toContain('think hook install');
      expect(missing.detail).not.toContain('MCP');
    });

    it('mcp: asks only for the MCP entry', () => {
      writeMcp({ mcpServers: { think: { command: 'node', args: [MCP] } } });
      const ok = check('mcp');
      expect(ok.status).toBe('pass');
      expect(ok.detail).toContain('Recall mode is mcp');

      writeMcp({});
      const missing = check('mcp');
      expect(missing.status).toBe('warn');
      expect(missing.detail).toContain('Recall mode is mcp, but no `think` MCP server registered');
      expect(missing.detail).toContain('think mcp install');
      expect(missing.detail).not.toContain('UserPromptSubmit');
    });
  });

  describe('inspectClaudeIntegration', () => {
    it('reports an entry under another prefix as registered, with a problem', () => {
      writeSettings({
        hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "/old/dist/hooks/user-prompt-submit.js"' }] }] },
      });
      writeMcp({ mcpServers: { think: { command: 'node', args: ['/old/dist/mcp/server.js'] } } });
      const state = inspectClaudeIntegration({ settingsPath, mcpConfigPath, hookScriptPath: HOOK, mcpServerPath: MCP });
      expect(state.hook.registered).toBe(true);
      expect(state.hook.problems).toHaveLength(1);
      expect(state.mcp.registered).toBe(true);
      expect(state.mcp.problems).toHaveLength(1);
    });

    it('reports nothing registered when the files are absent or carry no think entry', () => {
      const absent = inspectClaudeIntegration({ settingsPath, mcpConfigPath, hookScriptPath: HOOK, mcpServerPath: MCP });
      expect(absent.hook.registered).toBe(false);
      expect(absent.mcp.registered).toBe(false);

      writeSettings({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node other.js' }] }] } });
      writeMcp({ mcpServers: { other: { command: 'x', args: [] } } });
      const foreign = inspectClaudeIntegration({ settingsPath, mcpConfigPath, hookScriptPath: HOOK, mcpServerPath: MCP });
      expect(foreign.hook.registered).toBe(false);
      expect(foreign.mcp.registered).toBe(false);
    });
  });
});

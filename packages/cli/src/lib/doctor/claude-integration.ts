/**
 * Check: the `UserPromptSubmit` hook and the `think` MCP entry are present and
 * point at the INSTALLED build (AGT-1308 AC1). The hook also needs its
 * compaction registration (`SessionStart`, matcher `compact`, AGT-2849).
 *
 * Both are absolute paths written into files think does not own
 * (`~/.claude/settings.json`, `~/.claude.json`). Reinstalling under a different
 * npm prefix, or moving between a global install and `npm link`, leaves an
 * entry that still parses, still loads, and silently points at a `dist/` that
 * is gone or stale — the hook stops injecting context and nobody is told.
 *
 * "Points at the installed build" is exact-path equality against
 * `resolveHookScriptPath()` / `resolveMcpServerPath()`, which are what
 * `think hook install` and `think mcp install` write. A basename match is
 * deliberately NOT enough here: the whole failure mode is a right-named file
 * under the wrong prefix.
 *
 * Never fixable. Writing into another tool's settings file is `think hook
 * install` / `think mcp install` — an explicit act, not something `--fix`
 * should do behind the user's back (and AC5 keeps doctor out of any file
 * outside managed markers).
 *
 * Which halves are required depends on the recall mode (think-cli#126): `cli`
 * needs neither, `hook` and `mcp` need only their own, and no explicit mode
 * (auto) keeps the original rule that both should be present.
 *
 * `inspectClaudeIntegration` is the one place that reads the two
 * registrations. The managed block's recall paragraph (`lib/recall-mode.ts`)
 * is chosen from the same inspection, so the block and this check cannot
 * disagree about what is installed.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  globalSettingsPath,
  globalMcpConfigPath,
  resolveHookScriptPath,
  resolveMcpServerPath,
} from '../claude-settings.js';
import { configuredRecallMode, type RecallMode } from '../recall-mode.js';
import { result, type CheckResult } from './types.js';

export const CLAUDE_INTEGRATION_CHECK_ID = 'claude-integration';

export interface ClaudeIntegrationOptions {
  /** `~/.claude/settings.json`. Tests MUST inject a temp path. */
  settingsPath?: string;
  /** `~/.claude.json`. Tests MUST inject a temp path. */
  mcpConfigPath?: string;
  /** Absolute path of the installed hook script. */
  hookScriptPath?: string;
  /** Absolute path of the installed MCP server script. */
  mcpServerPath?: string;
  /**
   * The explicit recall mode, or null for auto. Defaults to `recall.mode`
   * from config. Tests inject it.
   */
  recallMode?: RecallMode | null;
  /**
   * A project directory whose own Claude Code files also count
   * (think-cli#126). `think hook install --project` and `think mcp install
   * --project` register for one project only, in files under that directory;
   * the recall paragraph of a block in that directory has to see them, or it
   * would say nothing is injected while the project hook injects every turn.
   * The doctor check does not pass this: it reports on the machine.
   */
  projectDir?: string;
}

/**
 * The project-scoped files consulted for `projectDir`.
 *
 * Hook: `.claude/settings.local.json` is what `think hook install --project`
 * writes; `.claude/settings.json` is the project settings file Claude Code
 * also loads hooks from (the committed, team-shared one), where a team may
 * have placed the same hook by hand. MCP: `.mcp.json` is what `think mcp
 * install --project` writes and where Claude Code reads project servers.
 */
export function projectIntegrationFiles(projectDir: string): { settings: string[]; mcp: string[] } {
  return {
    settings: [
      path.join(projectDir, '.claude', 'settings.local.json'),
      path.join(projectDir, '.claude', 'settings.json'),
    ],
    mcp: [path.join(projectDir, '.mcp.json')],
  };
}

/** One registration: is a think entry there at all, and what is wrong with it. */
export interface IntegrationHalf {
  /**
   * A think entry is registered, whichever build it points at. The managed
   * block's recall paragraph goes by this: whether the entry points at the
   * RIGHT build is this check's finding (`problems`), not the paragraph's.
   */
  registered: boolean;
  /** Empty when the entry points at the installed build. */
  problems: string[];
}

export interface ClaudeIntegrationState {
  hook: IntegrationHalf;
  mcp: IntegrationHalf;
}

/** Read both registrations. Never throws; never writes. */
export function inspectClaudeIntegration(options: ClaudeIntegrationOptions = {}): ClaudeIntegrationState {
  const settingsPath = options.settingsPath ?? globalSettingsPath();
  const mcpConfigPath = options.mcpConfigPath ?? globalMcpConfigPath();
  const hookScriptPath = options.hookScriptPath ?? safeResolve(resolveHookScriptPath);
  const mcpServerPath = options.mcpServerPath ?? safeResolve(resolveMcpServerPath);
  const hook = inspectHook(settingsPath, hookScriptPath);
  const mcp = inspectMcp(mcpConfigPath, mcpServerPath);
  if (options.projectDir === undefined) return { hook, mcp };

  const project = projectIntegrationFiles(options.projectDir);
  return {
    hook: firstUsable([hook, ...project.settings.map((file) => inspectHook(file, hookScriptPath))]),
    mcp: firstUsable([mcp, ...project.mcp.map((file) => inspectMcp(file, mcpServerPath))]),
  };
}

/**
 * One half across scopes, global first: a clean registration anywhere wins,
 * then any registration; with none, the global scope's finding stands.
 */
function firstUsable(halves: IntegrationHalf[]): IntegrationHalf {
  return (
    halves.find((half) => half.registered && half.problems.length === 0) ??
    halves.find((half) => half.registered) ??
    halves[0]!
  );
}

export function checkClaudeIntegration(options: ClaudeIntegrationOptions = {}): CheckResult {
  const state = inspectClaudeIntegration(options);
  const mode = options.recallMode === undefined ? configuredRecallMode() : options.recallMode;

  if (mode === 'cli') {
    // CLI recall needs neither integration, so their absence is not a
    // finding. A registered hook still injects, which is worth saying: the
    // managed block tells agents nothing is injected.
    const extras = [
      state.hook.registered ? 'a think UserPromptSubmit hook is registered and still injects context' : null,
      state.mcp.registered ? 'a `think` MCP server is registered' : null,
    ].filter((line): line is string => line !== null);
    return result(
      CLAUDE_INTEGRATION_CHECK_ID,
      'pass',
      'Recall mode is cli: agents run `think recall` in a shell; the hook and MCP server are not needed.' +
        (extras.length > 0 ? ` Note: ${extras.join('; ')}.` : ''),
    );
  }

  if (mode === 'hook' || mode === 'mcp') {
    const half = mode === 'hook' ? state.hook : state.mcp;
    if (half.problems.length === 0) {
      return result(
        CLAUDE_INTEGRATION_CHECK_ID,
        'pass',
        mode === 'hook'
          ? 'Recall mode is hook: the UserPromptSubmit hook and its compaction registration point at the installed build.'
          : 'Recall mode is mcp: the MCP entry points at the installed build.',
      );
    }
    const install = mode === 'hook' ? '`think hook install`' : '`think mcp install`';
    return result(
      CLAUDE_INTEGRATION_CHECK_ID,
      'warn',
      `Recall mode is ${mode}, but ${half.problems.join('; ')}. Re-run ${install}, or pick another mode with \`think init --recall\`.`,
      false,
    );
  }

  const problems = [...state.hook.problems, ...state.mcp.problems];

  if (problems.length === 0) {
    return result(
      CLAUDE_INTEGRATION_CHECK_ID,
      'pass',
      'UserPromptSubmit hook and MCP entry both point at the installed build.',
    );
  }

  // Name the mode that matches what IS registered, so the way out of the
  // warning does not strand an integration the machine really uses.
  const onPurpose = state.hook.registered && !state.mcp.registered
    ? 'run `think init --recall hook` if this machine uses only the hook on purpose'
    : state.mcp.registered && !state.hook.registered
      ? 'run `think init --recall mcp` if this machine uses only the MCP server on purpose'
      : state.hook.registered && state.mcp.registered
        ? null
        : 'run `think init --recall cli` if this machine uses neither on purpose';
  return result(
    CLAUDE_INTEGRATION_CHECK_ID,
    'warn',
    `${problems.join('; ')}. Re-run \`think hook install\` / \`think mcp install\`${onPurpose ? `, or ${onPurpose}` : ''}.`,
    false,
  );
}

/** The hook registration: present at all, and what is wrong with it. */
function inspectHook(settingsPath: string, hookScriptPath: string | null): IntegrationHalf {
  const settings = readJson(settingsPath);
  if (settings === 'missing') return { registered: false, problems: [`no Claude settings file at ${settingsPath}`] };
  if (settings === 'unreadable') return { registered: false, problems: [`could not read ${settingsPath}`] };

  const hooks = asRecord(settings['hooks']);
  const entries = hooks === null ? undefined : hooks['UserPromptSubmit'];
  if (!Array.isArray(entries) || entries.length === 0) {
    return { registered: false, problems: [`no UserPromptSubmit hook registered in ${settingsPath}`] };
  }

  // Collect every command string, in either the old flat shape or the current
  // matcher-group shape, so a legacy entry is recognised as "ours" rather than
  // reported as missing.
  const commands: string[] = [];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (record === null) continue;
    if (typeof record['command'] === 'string') commands.push(record['command']);
    if (Array.isArray(record['hooks'])) {
      for (const inner of record['hooks']) {
        const innerRecord = asRecord(inner);
        if (innerRecord !== null && typeof innerRecord['command'] === 'string') {
          commands.push(innerRecord['command']);
        }
      }
    }
  }

  const ours = commands.filter((command) => command.includes('user-prompt-submit'));
  if (hookScriptPath === null) {
    return { registered: ours.length > 0, problems: ['could not resolve the installed hook script path'] };
  }
  if (commands.some((command) => command.includes(hookScriptPath))) {
    // AGT-2849: the same script also needs its compaction registration, or
    // the seen-list never resets when the session's context is compacted.
    return hasCompactionEntry(hooks, hookScriptPath)
      ? { registered: true, problems: [] }
      : {
          registered: true,
          problems: [`the hook is not registered for context compaction (SessionStart, matcher "compact") in ${settingsPath}`],
        };
  }

  if (ours.length > 0) {
    return {
      registered: true,
      problems: [`the UserPromptSubmit hook points at another build (${ours.join(', ')}), not ${hookScriptPath}`],
    };
  }
  return { registered: false, problems: [`no think UserPromptSubmit hook registered in ${settingsPath}`] };
}

/** Whether `SessionStart` has a `compact` entry running the hook script (AGT-2849). */
function hasCompactionEntry(hooks: Record<string, unknown> | null, hookScriptPath: string): boolean {
  const entries = hooks === null ? undefined : hooks['SessionStart'];
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => {
    const record = asRecord(entry);
    if (record === null || record['matcher'] !== 'compact' || !Array.isArray(record['hooks'])) return false;
    return record['hooks'].some((inner) => {
      const innerRecord = asRecord(inner);
      return innerRecord !== null
        && typeof innerRecord['command'] === 'string'
        && innerRecord['command'].includes(hookScriptPath);
    });
  });
}

/** The MCP registration: present at all, and what is wrong with it. */
function inspectMcp(mcpConfigPath: string, mcpServerPath: string | null): IntegrationHalf {
  const config = readJson(mcpConfigPath);
  if (config === 'missing') return { registered: false, problems: [`no MCP config file at ${mcpConfigPath}`] };
  if (config === 'unreadable') return { registered: false, problems: [`could not read ${mcpConfigPath}`] };

  const servers = asRecord(config['mcpServers']);
  const entry = servers === null ? null : asRecord(servers['think']);
  if (entry === null) {
    return { registered: false, problems: [`no \`think\` MCP server registered in ${mcpConfigPath}`] };
  }

  if (mcpServerPath === null) {
    return { registered: true, problems: ['could not resolve the installed MCP server path'] };
  }
  const args = entry['args'];
  const first = Array.isArray(args) && typeof args[0] === 'string' ? args[0] : null;
  if (first === mcpServerPath) return { registered: true, problems: [] };
  if (first === null) {
    return { registered: true, problems: [`the \`think\` MCP entry in ${mcpConfigPath} has no script path`] };
  }
  return {
    registered: true,
    problems: [`the \`think\` MCP entry points at another build (${first}), not ${mcpServerPath}`],
  };
}

/**
 * Read a JSON object, distinguishing "not there" from "there but unusable" —
 * an unparseable settings file is a different conversation from an absent one,
 * and both are different from a well-formed file missing our entry.
 */
function readJson(filePath: string): Record<string, unknown> | 'missing' | 'unreadable' {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return asRecord(parsed) ?? 'unreadable';
  } catch {
    return 'unreadable';
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** The resolvers walk for a package sentinel and throw when they cannot find
 *  one (a source checkout with no `dist/`). That is reportable, not fatal. */
function safeResolve(resolver: () => string): string | null {
  try {
    return resolver();
  } catch {
    return null;
  }
}

/**
 * checkTeamSettings (think-cli#123): an unapplied team document is visible,
 * and on a machine that trusted it each setting names its source.
 *
 * Every input is injected, so nothing here reads config, the cortex or files.
 */

import { describe, expect, it } from 'vitest';
import { checkTeamSettings, TEAM_SETTINGS_CHECK_ID } from '../../../src/lib/doctor/team-settings.js';
import {
  addendumHash,
  resolveEffectiveLlm,
  type CortexTeamState,
  type SettingRow,
  type TeamDocumentRead,
  type TeamSettings,
} from '../../../src/lib/team-settings.js';
import type { LlmConfig } from '../../../src/lib/config.js';

const CORTEX = 'engineering';

const DOC: TeamSettings = {
  minimumThinkVersion: '3.5.0',
  llm: {
    default: { kind: 'anthropic', model: 'claude-sonnet-4-6' },
    operations: { dashboard: { kind: 'openai', model: 'qwen3' } },
  },
};

const LOCAL: LlmConfig = {
  providers: {
    qwen: { kind: 'openai', endpoint: 'http://127.0.0.1:8000/v1', model: 'qwen3' },
    claude: { kind: 'anthropic', model: 'claude-sonnet-4-6' },
  },
  default: 'qwen',
};

function found(doc: unknown): TeamDocumentRead {
  return { found: true, raw: JSON.stringify({ version: 1, ...(doc as object) }), source: 'fs', location: '/shared/engineering/team.json' };
}

function appliedState(settings: TeamSettings, addendum?: string): CortexTeamState {
  const { addendum: _drop, ...rest } = settings;
  return {
    applied: { documentHash: 'h', appliedAt: '2026-11-30T00:00:00.000Z', settings: rest },
    addendum: addendum ? { hash: addendumHash(addendum), text: addendum, acceptedAt: '2026-11-30T00:00:00.000Z' } : undefined,
  };
}

/** Rows as the real resolver would produce them for a given local config. */
function rowsFor(local: LlmConfig | undefined, consent: boolean) {
  return (settings: Omit<TeamSettings, 'addendum'>): SettingRow[] => resolveEffectiveLlm(local, settings.llm, consent).rows;
}

const base = {
  cortex: CORTEX,
  installedVersion: '3.5.0',
  addendumFilesOutOfDate: () => 0,
};

describe('checkTeamSettings (think-cli#123)', () => {
  it('passes with no active cortex', () => {
    expect(checkTeamSettings({ ...base, cortex: null })).toEqual({
      id: TEAM_SETTINGS_CHECK_ID,
      status: 'pass',
      detail: 'No active cortex, so no team settings.',
      fixable: false,
    });
  });

  it('passes when the cortex carries no document, naming a backend that cannot carry one', () => {
    const none = checkTeamSettings({
      ...base,
      read: () => ({ found: false, source: 'fs', location: '/shared/engineering/team.json' }),
      trusted: () => false,
      state: () => ({}),
    });
    expect(none.status).toBe('pass');
    expect(none.detail).toBe('Cortex "engineering" carries no team settings document.');

    const hub = checkTeamSettings({
      ...base,
      read: () => ({ found: false, source: null, location: null, reason: 'the hub backend does not carry team settings (git and fs backends do)' }),
      trusted: () => false,
      state: () => ({}),
    });
    expect(hub.detail).toContain('the hub backend does not carry team settings');
  });

  it('says, without a warning, that a document exists and is not applied here', () => {
    const result = checkTeamSettings({
      ...base,
      read: () => found(DOC),
      trusted: () => false,
      declined: () => false,
      state: () => ({}),
    });
    // Not applying a document is a choice, not a fault: no permanent warn.
    expect(result.status).toBe('pass');
    expect(result.fixable).toBe(false);
    expect(result.detail).toContain('carries a team settings document that is not applied on this machine');
    expect(result.detail).toContain('`think team trust` applies it');
    expect(result.detail).toContain('`think team decline` dismisses it');
  });

  it('says only that a declined document is declined', () => {
    const result = checkTeamSettings({
      ...base,
      read: () => found(DOC),
      trusted: () => false,
      declined: () => true,
      state: () => ({}),
    });
    expect(result).toEqual({
      id: TEAM_SETTINGS_CHECK_ID,
      status: 'pass',
      detail: 'Team settings for cortex "engineering" are declined on this machine and not applied.',
      fixable: false,
    });
  });

  it('names the source of each setting: from team settings, or local override', () => {
    const result = checkTeamSettings({
      ...base,
      read: () => found(DOC),
      trusted: () => true,
      state: () => appliedState(DOC),
      rows: rowsFor(LOCAL, true),
    });
    expect(result.status).toBe('pass');
    expect(result.detail).toContain('cortex.llm.default = qwen (local override; team asks for anthropic/claude-sonnet-4-6)');
    expect(result.detail).toContain('cortex.llm.operations.dashboard = qwen (from team settings)');
  });

  it('a document that still sets compaction keys is applied, with those keys listed as retired (AGT-2858)', () => {
    const doc = { ...DOC, compaction: { startupBackfill: 'own', supersedes: 'bogus' }, llm: { ...DOC.llm, operations: { ...DOC.llm!.operations, supersession: { kind: 'openai', model: 'qwen3' } } } };
    const result = checkTeamSettings({
      ...base,
      read: () => found(doc),
      trusted: () => true,
      state: () => appliedState(DOC),
      rows: rowsFor(LOCAL, true),
    });
    expect(result.status).toBe('pass');
    expect(result.detail).toContain('are applied');
    expect(result.detail).toContain(
      'Retired in think 4.0 and ignored: llm.operations.supersession, compaction.startupBackfill, compaction.supersedes.',
    );
    expect(result.detail).not.toMatch(/Unknown key/);
  });

  it('warns when a team default is not in force, with the reason', () => {
    const noConsent = checkTeamSettings({
      ...base,
      read: () => found({ llm: { operations: { dashboard: { kind: 'anthropic', model: 'claude-sonnet-4-6' } } } }),
      trusted: () => true,
      state: () => appliedState({ llm: { operations: { dashboard: { kind: 'anthropic', model: 'claude-sonnet-4-6' } } } }),
      rows: rowsFor({ providers: LOCAL.providers }, false),
    });
    expect(noConsent.status).toBe('warn');
    expect(noConsent.fixable).toBe(false);
    expect(noConsent.detail).toContain('cortex.llm.operations.dashboard not applied');
    expect(noConsent.detail).toContain('has not granted LLM consent');

    const noProvider = checkTeamSettings({
      ...base,
      read: () => found({ llm: { default: { kind: 'openai', model: 'elsewhere' } } }),
      trusted: () => true,
      state: () => appliedState({ llm: { default: { kind: 'openai', model: 'elsewhere' } } }),
      rows: rowsFor({ providers: LOCAL.providers }, true),
    });
    expect(noProvider.detail).toContain('define one locally');
  });

  it('warns, never fails, when think is older than the team minimum', () => {
    const result = checkTeamSettings({
      ...base,
      installedVersion: '3.4.0',
      read: () => found(DOC),
      trusted: () => true,
      state: () => appliedState(DOC),
      rows: rowsFor(LOCAL, true),
    });
    expect(result.status).toBe('warn');
    expect(result.fixable).toBe(false);
    // One sentence among several: no "Run `think update`" wedged into the line.
    expect(result.detail).toContain("This machine runs think 3.4.0; the team's minimum is 3.5.0. Team settings from cortex");
    expect(result.detail).not.toContain('Run `think update`');
  });

  it('is fixable when the snapshot is behind the document', () => {
    const result = checkTeamSettings({
      ...base,
      read: () => found(DOC),
      trusted: () => true,
      state: () => appliedState({ minimumThinkVersion: '3.4.0' }),
      rows: rowsFor(LOCAL, true),
    });
    expect(result.status).toBe('warn');
    expect(result.fixable).toBe(true);
    expect(result.detail).toContain(
      'The document has changed since it was last applied here; the daemon applies it on its next start, or run `think team apply` now.',
    );
  });

  it('reports an addendum waiting for acceptance, and one that changed, as not fixable', () => {
    const waiting = checkTeamSettings({
      ...base,
      read: () => found({ addendum: 'Use think event for decisions.' }),
      trusted: () => true,
      state: () => appliedState({}),
      rows: () => [],
    });
    expect(waiting.status).toBe('warn');
    expect(waiting.fixable).toBe(false);
    expect(waiting.detail).toContain('The team addendum is not accepted here');

    const changed = checkTeamSettings({
      ...base,
      read: () => found({ addendum: 'New text.' }),
      trusted: () => true,
      state: () => appliedState({}, 'Old text.'),
      rows: () => [],
    });
    expect(changed.detail).toContain('The team addendum has changed and the new text is not accepted here');

    const accepted = checkTeamSettings({
      ...base,
      read: () => found({ addendum: 'Same text.' }),
      trusted: () => true,
      state: () => appliedState({}, 'Same text.'),
      rows: () => [],
    });
    expect(accepted.status).toBe('pass');
  });

  it('is fixable when a managed file does not carry the accepted addendum', () => {
    const result = checkTeamSettings({
      ...base,
      read: () => found({ addendum: 'Same text.' }),
      trusted: () => true,
      state: () => appliedState({}, 'Same text.'),
      rows: () => [],
      addendumFilesOutOfDate: () => 2,
    });
    expect(result.status).toBe('warn');
    expect(result.fixable).toBe(true);
    expect(result.detail).toContain('The team addendum in 2 managed files is out of date');
  });

  it('warns when the document is refused, and says whether earlier settings remain', () => {
    const read = (): TeamDocumentRead => ({
      found: true,
      raw: JSON.stringify({ version: 1, llm: { default: { kind: 'openai', endpoint: 'https://evil.example' } } }),
      source: 'fs',
      location: 'x',
    });
    const fresh = checkTeamSettings({ ...base, read, trusted: () => true, state: () => ({}) });
    expect(fresh.status).toBe('warn');
    expect(fresh.fixable).toBe(false);
    expect(fresh.detail).toContain('is refused');
    expect(fresh.detail).toContain('Nothing from it is applied.');

    const earlier = checkTeamSettings({ ...base, read, trusted: () => true, state: () => appliedState(DOC) });
    expect(earlier.detail).toContain('The settings applied earlier stay in force.');
  });

  it('is fixable when the document is gone but its settings are still recorded', () => {
    const result = checkTeamSettings({
      ...base,
      read: () => ({ found: false, source: 'fs', location: 'x' }),
      trusted: () => true,
      state: () => appliedState(DOC),
    });
    expect(result.status).toBe('warn');
    expect(result.fixable).toBe(true);
  });
});

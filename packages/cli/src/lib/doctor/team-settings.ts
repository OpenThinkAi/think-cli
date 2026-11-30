/**
 * Check: the active cortex's team settings document, and what this machine
 * does with it (think-cli#123).
 *
 * A team document is applied only on machines that trusted it, so the first
 * job here is to make an unapplied document visible. On a machine that did
 * trust it, the check names where each setting comes from ("from team
 * settings" / "local override"), and warns when something the team asked for
 * is not in force: a default with no matching local provider or no consent, a
 * think older than the team's minimum, an addendum waiting for acceptance, or
 * a snapshot that is behind the document.
 *
 * `--fix` re-runs the apply step (`runTeamApply`), the same one `think update`
 * and daemon start run. It never trusts a document and never accepts an
 * addendum; both stay explicit commands.
 */

import { syncTeamAddendum } from '../team-addendum.js';
import {
  activeCortexName,
  addendumHash,
  describeEffectiveSettings,
  isTeamTrusted,
  minimumVersionWarning,
  parseTeamDocument,
  readCortexTeamState,
  readTeamDocument,
  type CortexTeamState,
  type SettingRow,
  type TeamDocumentRead,
  type TeamSettings,
} from '../team-settings.js';
import { result, type CheckResult } from './types.js';

export const TEAM_SETTINGS_CHECK_ID = 'team-settings';

export interface TeamSettingsCheckOptions {
  /** Active cortex. Tests inject; production reads local config. */
  cortex?: string | null;
  read?: (cortex: string) => TeamDocumentRead;
  trusted?: (cortex: string) => boolean;
  state?: (cortex: string) => CortexTeamState;
  rows?: (settings: Omit<TeamSettings, 'addendum'>) => SettingRow[];
  /** Installed think version, for the minimum-version comparison. */
  installedVersion?: string;
  /** Number of managed files whose addendum block differs from the accepted text. */
  addendumFilesOutOfDate?: (cortex: string, state: CortexTeamState) => number;
}

function describeRow(row: SettingRow): string {
  if (row.source === 'team') return `${row.key} = ${row.effective} (from team settings)`;
  if (row.source === 'local') return `${row.key} = ${row.effective} (local override; team asks for ${row.teamValue})`;
  return `${row.key} not applied (team asks for ${row.teamValue}: ${row.reason})`;
}

function defaultAddendumFilesOutOfDate(cortex: string, state: CortexTeamState): number {
  const dry = syncTeamAddendum(
    state.addendum ? { cortex, text: state.addendum.text, hash: state.addendum.hash } : null,
    { dryRun: true },
  );
  return dry.written.length + dry.removed.length;
}

export function checkTeamSettings(options: TeamSettingsCheckOptions = {}): CheckResult {
  const cortex = options.cortex !== undefined ? options.cortex : activeCortexName();
  if (!cortex) return result(TEAM_SETTINGS_CHECK_ID, 'pass', 'No active cortex, so no team settings.');

  const read = (options.read ?? readTeamDocument)(cortex);
  const trusted = (options.trusted ?? isTeamTrusted)(cortex);
  const state = (options.state ?? readCortexTeamState)(cortex);

  if (!read.found) {
    if (trusted && (state.applied || state.addendum)) {
      return result(
        TEAM_SETTINGS_CHECK_ID,
        'warn',
        `Cortex "${cortex}" no longer carries a team settings document, but settings from it are still recorded here. \`think team apply\` clears them.`,
        true,
      );
    }
    return result(
      TEAM_SETTINGS_CHECK_ID,
      'pass',
      `Cortex "${cortex}" carries no team settings document${read.reason ? ` (${read.reason})` : ''}.`,
    );
  }

  if (!trusted) {
    return result(
      TEAM_SETTINGS_CHECK_ID,
      'warn',
      `Cortex "${cortex}" carries a team settings document that is not applied on this machine. Review it with \`think team show\`, then run \`think team trust\` to apply it.`,
    );
  }

  const parsed = parseTeamDocument(read.raw);
  if (!parsed.ok) {
    return result(
      TEAM_SETTINGS_CHECK_ID,
      'warn',
      `The team settings document for cortex "${cortex}" is refused: ${parsed.errors.join('; ')}.` +
        (state.applied ? ' The settings applied earlier stay in force.' : ' Nothing from it is applied.'),
    );
  }

  const { addendum, ...settings } = parsed.settings;
  const problems: string[] = [];
  let fixable = false;

  if (!state.applied || JSON.stringify(state.applied.settings) !== JSON.stringify(settings)) {
    problems.push('the document has changed since it was last applied here');
    fixable = true;
  }
  const versionWarning = minimumVersionWarning(settings.minimumThinkVersion, options.installedVersion);
  if (versionWarning) problems.push(versionWarning.replace(/\.$/, ''));

  const rows = (options.rows ?? describeEffectiveSettings)(settings);

  if (addendum !== undefined && state.addendum?.hash !== addendumHash(addendum)) {
    problems.push(
      state.addendum
        ? 'the team addendum has changed and the new text is not accepted here (`think team addendum show`)'
        : 'the team addendum is not accepted here (`think team addendum show`)',
    );
  }
  const filesOutOfDate = (options.addendumFilesOutOfDate ?? defaultAddendumFilesOutOfDate)(cortex, state);
  if (filesOutOfDate > 0) {
    problems.push(`the team addendum in ${filesOutOfDate} managed file${filesOutOfDate === 1 ? '' : 's'} is out of date`);
    fixable = true;
  }
  for (const key of parsed.ignored) problems.push(`unknown key ignored: ${key}`);

  const sources = rows.length > 0 ? rows.map(describeRow).join('; ') : 'it sets no LLM or compaction defaults';
  const unapplied = rows.some((row) => row.source === 'not-applied');

  if (problems.length === 0 && !unapplied) {
    return result(TEAM_SETTINGS_CHECK_ID, 'pass', `Team settings from cortex "${cortex}" are applied: ${sources}.`);
  }
  const lead = problems.length > 0 ? `${capitalize(problems.join('; '))}. ` : '';
  return result(
    TEAM_SETTINGS_CHECK_ID,
    'warn',
    `${lead}Team settings from cortex "${cortex}": ${sources}.`,
    fixable,
  );
}

function capitalize(text: string): string {
  return text.length === 0 ? text : text[0].toUpperCase() + text.slice(1);
}

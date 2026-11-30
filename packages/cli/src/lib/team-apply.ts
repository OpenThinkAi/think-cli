/**
 * One call that brings this machine in line with the active cortex's team
 * settings (think-cli#123): refresh the applied snapshot, then make the
 * managed files carry exactly the accepted addendum. Run by `think update`
 * (through `refresh-blocks-internal`), daemon start, `think team apply`,
 * `think team trust` / `untrust` / `decline` and `think doctor --fix`.
 *
 * Never throws and never prompts. Every note and warning it returns is a
 * complete, capitalised sentence, ready to print.
 */

import { syncTeamAddendum, type AddendumSyncResult } from './team-addendum.js';
import { applyTeamSettings, type ApplyOptions, type ApplyReport } from './team-settings.js';

export interface TeamApplyResult {
  report: ApplyReport;
  addendum: AddendumSyncResult;
  /** `report.notes` plus what happened to the addendum in files. */
  notes: string[];
  /** `report.warnings` plus addendum file failures. */
  warnings: string[];
}

export function runTeamApply(options: Pick<ApplyOptions, 'channel'> = {}): TeamApplyResult {
  let report: ApplyReport;
  try {
    report = applyTeamSettings(options);
  } catch (err) {
    report = {
      status: 'no-cortex',
      cortex: null,
      location: null,
      notes: [],
      warnings: [`Could not apply team settings: ${err instanceof Error ? err.message : String(err)}.`],
      addendum: { state: 'none' },
      acceptedAddendum: null,
    };
    return { report, addendum: { written: [], removed: [], failures: [] }, notes: [], warnings: report.warnings };
  }

  // The addendum in files always mirrors local state: the accepted text when
  // there is one, nothing otherwise. With no active cortex there is no state
  // to mirror, and files are left alone. `syncTeamAddendum` does not throw.
  const addendum: AddendumSyncResult = report.cortex
    ? syncTeamAddendum(report.acceptedAddendum ? { cortex: report.cortex, ...report.acceptedAddendum } : null)
    : { written: [], removed: [], failures: [] };

  const notes = [...report.notes];
  const warnings = [...report.warnings];
  if (addendum.written.length > 0) {
    notes.push(`Wrote the accepted team addendum to ${addendum.written.length} file${addendum.written.length === 1 ? '' : 's'}.`);
  }
  if (addendum.removed.length > 0) {
    notes.push(`Removed the team addendum from ${addendum.removed.length} file${addendum.removed.length === 1 ? '' : 's'}.`);
  }
  for (const failure of addendum.failures) {
    warnings.push(`Could not update the team addendum in ${failure.path}: ${failure.reason}.`);
  }
  return { report, addendum, notes, warnings };
}

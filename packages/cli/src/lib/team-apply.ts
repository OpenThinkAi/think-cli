/**
 * One call that brings this machine in line with the active cortex's team
 * settings (think-cli#123): refresh the applied snapshot, then make the
 * managed files carry exactly the accepted addendum. Run by `think update`
 * (through `refresh-blocks-internal`), daemon start, `think team apply`,
 * `think team trust` / `untrust` and `think doctor --fix`.
 *
 * Never throws and never prompts.
 */

import { syncTeamAddendum, type AddendumSyncResult } from './team-addendum.js';
import { applyTeamSettings, readCortexTeamState, type ApplyReport } from './team-settings.js';

export interface TeamApplyResult {
  report: ApplyReport;
  addendum: AddendumSyncResult;
  /** `report.notes` plus what happened to the addendum in files. */
  notes: string[];
  /** `report.warnings` plus addendum file failures. */
  warnings: string[];
}

export function runTeamApply(): TeamApplyResult {
  let report: ApplyReport;
  try {
    report = applyTeamSettings();
  } catch (err) {
    report = {
      status: 'no-cortex',
      cortex: null,
      location: null,
      notes: [],
      warnings: [`could not apply team settings: ${err instanceof Error ? err.message : String(err)}`],
      addendum: { state: 'none' },
      addendumText: null,
    };
    return { report, addendum: { written: [], removed: [], failures: [] }, notes: [], warnings: report.warnings };
  }

  // The addendum in files always mirrors local state: the accepted text when
  // there is one, nothing otherwise. With no active cortex there is no state
  // to mirror, and files are left alone.
  let addendum: AddendumSyncResult = { written: [], removed: [], failures: [] };
  if (report.cortex) {
    let accepted;
    try {
      accepted = report.addendumText === null ? undefined : readCortexTeamState(report.cortex).addendum;
      addendum = syncTeamAddendum(
        accepted ? { cortex: report.cortex, text: accepted.text, hash: accepted.hash } : null,
      );
    } catch (err) {
      report.warnings.push(`could not update the team addendum: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const notes = [...report.notes];
  const warnings = [...report.warnings];
  if (addendum.written.length > 0) {
    notes.push(`wrote the accepted team addendum to ${addendum.written.length} file${addendum.written.length === 1 ? '' : 's'}.`);
  }
  if (addendum.removed.length > 0) {
    notes.push(`removed the team addendum from ${addendum.removed.length} file${addendum.removed.length === 1 ? '' : 's'}.`);
  }
  for (const failure of addendum.failures) {
    warnings.push(`could not update the team addendum in ${failure.path}: ${failure.reason}.`);
  }
  return { report, addendum, notes, warnings };
}

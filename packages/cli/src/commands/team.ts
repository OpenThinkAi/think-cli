/**
 * `think team` — team settings carried in the cortex (think-cli#123).
 *
 * A cortex can carry one small settings document. Each machine that trusts it
 * takes its values as defaults: which of the machine's own LLM providers runs
 * which operation, the startup-backfill mode, a minimum think version, and an
 * optional addendum of agent guidance. See `lib/team-settings.ts` for what the
 * document may and may not do, and SECURITY.md ("Team settings") for why.
 *
 *   think team init [file]        write a starter document to a local file
 *   think team validate <file>    check a document before publishing it
 *   think team publish <file>     store it in the active cortex
 *   think team show               the cortex's document and what applies here
 *   think team trust | untrust    apply (or stop applying) it on this machine
 *   think team decline            do not apply it, and stop mentioning it
 *   think team apply              re-read the document now
 *   think team addendum show | accept | remove
 *
 * Everything here works on the ACTIVE cortex: its settings are the ones that
 * steer this machine.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import chalk from 'chalk';
import { runTeamApply, type TeamApplyResult } from '../lib/team-apply.js';
import { fetchTeamDocumentRef, publishTeamDocument } from '../lib/team-publish.js';
import {
  MAX_TEAM_DOCUMENT_BYTES,
  TEAM_DOCUMENT_FILE,
  acceptTeamAddendum,
  activeCortexName,
  addendumHash,
  clearAcceptedAddendum,
  describeEffectiveSettings,
  isTeamDeclined,
  isTeamTrusted,
  minimumVersionWarning,
  parseTeamDocument,
  readCortexTeamState,
  readTeamDocument,
  setTeamDeclined,
  setTeamTrusted,
  starterTeamDocument,
  type SettingRow,
  type TeamDocumentParse,
} from '../lib/team-settings.js';

function requireCortex(cmd: string): string | null {
  const cortex = activeCortexName();
  if (!cortex) {
    console.error(chalk.red(`${cmd}: no active cortex. Run \`think cortex setup\` first.`));
    process.exitCode = 1;
    return null;
  }
  return cortex;
}

function readLocalFile(cmd: string, file: string): string | null {
  try {
    const stat = fs.statSync(file);
    if (stat.size > MAX_TEAM_DOCUMENT_BYTES) {
      console.error(chalk.red(`${cmd}: ${file} is larger than ${MAX_TEAM_DOCUMENT_BYTES} bytes.`));
      process.exitCode = 1;
      return null;
    }
    return fs.readFileSync(file, 'utf-8');
  } catch (err) {
    console.error(chalk.red(`${cmd}: could not read ${file}: ${err instanceof Error ? err.message : String(err)}`));
    process.exitCode = 1;
    return null;
  }
}

function sourceLabel(row: SettingRow): string {
  if (row.source === 'team') return chalk.green('from team settings');
  if (row.source === 'local') return chalk.cyan('local override');
  return chalk.yellow(`not applied: ${row.reason}`);
}

/** What a parsed document asks for, one line per setting. */
function printDocument(parsed: TeamDocumentParse): void {
  const s = parsed.settings;
  const lines: string[] = [];
  if (s.minimumThinkVersion) lines.push(`minimum think version  ${s.minimumThinkVersion}`);
  const describe = (sel: { kind: string; model?: string }) => (sel.model ? `${sel.kind}/${sel.model}` : sel.kind);
  if (s.llm?.default) lines.push(`cortex.llm.default  ${describe(s.llm.default)}`);
  for (const [op, sel] of Object.entries(s.llm?.operations ?? {})) {
    lines.push(`cortex.llm.operations.${op}  ${describe(sel)}`);
  }
  if (s.llm?.fallback) lines.push(`cortex.llm.fallback  ${s.llm.fallback === 'skip' ? 'skip' : describe(s.llm.fallback)}`);
  if (s.compaction?.startupBackfill) lines.push(`compaction.startupBackfill  ${s.compaction.startupBackfill}`);
  if (s.compaction?.supersedes) lines.push(`compaction.supersedes  ${s.compaction.supersedes}`);
  if (s.addendum) {
    lines.push(`addendum  ${s.addendum.length} characters, sha256 ${addendumHash(s.addendum)}`);
  }
  if (lines.length === 0) lines.push(chalk.dim('(the document sets nothing)'));
  for (const line of lines) console.log(`  ${line}`);
  for (const key of parsed.ignored) console.log(chalk.yellow(`  ignored (not a known setting): ${key}`));
}

/** Notes and warnings arrive as finished sentences. */
function printApply(result: TeamApplyResult): void {
  for (const note of result.notes) console.log(chalk.green('✓') + ` ${note}`);
  for (const warning of result.warnings) console.error(chalk.yellow('⚠') + ` ${warning}`);
}

// ---------------------------------------------------------------------------

const initSubcommand = new Command('init')
  .description('Write a starter team settings document to a local file')
  .argument('[file]', 'Where to write it', TEAM_DOCUMENT_FILE)
  .action((file: string) => {
    const target = path.resolve(file);
    if (fs.existsSync(target)) {
      console.error(chalk.red(`team init: ${target} already exists.`));
      process.exitCode = 1;
      return;
    }
    fs.writeFileSync(target, starterTeamDocument(), 'utf-8');
    console.log(chalk.green('✓') + ` Wrote ${target}`);
    console.log(chalk.dim('  Edit it (the model ids are placeholders), check it with `think team validate`,'));
    console.log(chalk.dim('  then `think team publish` stores it in the cortex.'));
    console.log(chalk.dim('  Nothing is applied on any machine until that machine runs `think team trust`.'));
  });

const validateSubcommand = new Command('validate')
  .description('Check a team settings document before publishing it')
  .argument('<file>', 'The document to check')
  .action((file: string) => {
    const raw = readLocalFile('team validate', file);
    if (raw === null) return;
    const parsed = parseTeamDocument(raw);
    if (!parsed.ok) {
      console.error(chalk.red('✗') + ' Not a valid team settings document:');
      for (const error of parsed.errors) console.error(`  ${error}`);
      process.exitCode = 1;
      return;
    }
    console.log(chalk.green('✓') + ' Valid. It asks for:');
    printDocument(parsed);
  });

const publishSubcommand = new Command('publish')
  .description('Store a team settings document in the active cortex')
  .argument('<file>', 'The document to publish')
  .action((file: string) => {
    const cortex = requireCortex('team publish');
    if (!cortex) return;
    const raw = readLocalFile('team publish', file);
    if (raw === null) return;
    const parsed = parseTeamDocument(raw);
    if (!parsed.ok) {
      console.error(chalk.red('✗') + ' Not published. The document is not valid:');
      for (const error of parsed.errors) console.error(`  ${error}`);
      process.exitCode = 1;
      return;
    }
    const result = publishTeamDocument(cortex, raw);
    if (!result.ok) {
      console.error(chalk.red('✗') + ` Not published: ${result.reason}.`);
      process.exitCode = 1;
      return;
    }
    console.log(chalk.green('✓') + ` Published team settings for cortex "${cortex}" (${result.location}).`);
    printDocument(parsed);
    console.log(chalk.dim('  Each machine applies it on its next `think update` or daemon start, once it has run `think team trust`.'));
    console.log(chalk.dim('  Anyone who can write to this cortex can publish; there is no separate owner role.'));
  });

const showSubcommand = new Command('show')
  .description('Show the cortex team settings and what applies on this machine')
  .option('--json', 'Machine-readable output')
  .action((opts: { json?: boolean }) => {
    const cortex = requireCortex('team show');
    if (!cortex) return;
    const read = readTeamDocument(cortex);
    const trusted = isTeamTrusted(cortex);
    const declined = isTeamDeclined(cortex);
    const state = readCortexTeamState(cortex);
    const parsed = read.found ? parseTeamDocument(read.raw) : null;
    const rows = parsed?.ok ? describeEffectiveSettings(parsed.settings) : [];
    const documentAddendum = parsed?.ok ? parsed.settings.addendum : undefined;

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            cortex,
            location: read.location,
            found: read.found,
            trusted,
            declined,
            valid: parsed ? parsed.ok : null,
            errors: parsed?.errors ?? [],
            ignored: parsed?.ignored ?? [],
            settings: parsed?.ok ? { ...parsed.settings, addendum: undefined } : null,
            effective: trusted ? rows : [],
            appliedAt: state.applied?.appliedAt ?? null,
            addendum: {
              documentHash: documentAddendum ? addendumHash(documentAddendum) : null,
              acceptedHash: state.addendum?.hash ?? null,
            },
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(`${chalk.bold('cortex')}  ${cortex}`);
    if (!read.found) {
      console.log(chalk.dim(`No team settings document${read.location ? ` at ${read.location}` : ''}.`));
      if (read.reason) console.log(chalk.dim(`  (${read.reason})`));
      return;
    }
    console.log(`${chalk.bold('document')}  ${read.location}`);
    if (!parsed!.ok) {
      console.error(chalk.red('✗') + ' The document is refused and nothing from it is applied:');
      for (const error of parsed!.errors) console.error(`  ${error}`);
      process.exitCode = 1;
      return;
    }
    console.log(chalk.bold('It asks for:'));
    printDocument(parsed!);
    console.log();

    if (!trusted) {
      console.log(
        declined
          ? chalk.dim('Declined on this machine. `think team trust` applies it.')
          : chalk.yellow('Not applied on this machine.') + ' `think team trust` applies it; `think team decline` dismisses it.',
      );
      return;
    }
    console.log(chalk.bold('On this machine:') + chalk.dim(state.applied ? `  (applied ${state.applied.appliedAt})` : '  (not applied yet; run `think team apply`)'));
    if (rows.length === 0) console.log(chalk.dim('  (no settings to apply)'));
    for (const row of rows) {
      console.log(`  ${row.key}  ${row.effective}  ${sourceLabel(row)}`);
    }
    const versionWarning = minimumVersionWarning(parsed!.settings.minimumThinkVersion);
    if (versionWarning) console.log(chalk.yellow(`  ${versionWarning} Run \`think update\`.`));
    if (documentAddendum) {
      console.log(
        state.addendum?.hash === addendumHash(documentAddendum)
          ? '  addendum  accepted'
          : chalk.yellow(`  addendum  ${state.addendum ? 'changed; ' : ''}not accepted (\`think team addendum show\`)`),
      );
    }
  });

const trustSubcommand = new Command('trust')
  .description('Apply the active cortex team settings on this machine')
  .action(() => {
    const cortex = requireCortex('team trust');
    if (!cortex) return;
    const read = readTeamDocument(cortex);
    if (!read.found && read.source === null) {
      // No backend that could ever carry a document (the hub backend, or no
      // backend at all): trusting would be a promise nothing can keep.
      console.error(chalk.red('✗') + ` Not trusted: ${read.reason ?? 'this cortex cannot carry team settings'}.`);
      process.exitCode = 1;
      return;
    }
    if (read.found) {
      const parsed = parseTeamDocument(read.raw);
      if (!parsed.ok) {
        console.error(chalk.red('✗') + ' Not trusted: the document is refused as it stands:');
        for (const error of parsed.errors) console.error(`  ${error}`);
        process.exitCode = 1;
        return;
      }
    }
    setTeamTrusted(cortex, true);
    console.log(
      read.found
        ? chalk.green('✓') + ` Team settings for cortex "${cortex}" are now applied on this machine.`
        : chalk.green('✓') + ` Cortex "${cortex}" has no team settings document yet. This machine will apply one when it is published.`,
    );
    console.log(chalk.dim('  Later changes to the document apply on `think update` and daemon start, without asking again.'));
    console.log(chalk.dim('  It can only pick among this machine\'s own LLM providers, set the startup-backfill mode and'));
    console.log(chalk.dim('  name a minimum version. Local config still overrides it. `think team untrust` stops it.'));
    printApply(runTeamApply());
  });

const untrustSubcommand = new Command('untrust')
  .description('Stop applying the active cortex team settings on this machine')
  .action(() => {
    const cortex = requireCortex('team untrust');
    if (!cortex) return;
    const changed = setTeamTrusted(cortex, false);
    const result = runTeamApply();
    console.log(
      changed
        ? chalk.green('✓') + ` Team settings for cortex "${cortex}" no longer apply on this machine.`
        : chalk.dim(`Team settings for cortex "${cortex}" were not trusted.`),
    );
    for (const note of result.notes) console.log(chalk.green('✓') + ` ${note}`);
  });

const declineSubcommand = new Command('decline')
  .description('Do not apply the cortex team settings here, and stop mentioning them')
  .action(() => {
    const cortex = requireCortex('team decline');
    if (!cortex) return;
    setTeamDeclined(cortex, true);
    const result = runTeamApply();
    console.log(chalk.green('✓') + ` Team settings for cortex "${cortex}" are declined on this machine.`);
    for (const note of result.notes) console.log(chalk.green('✓') + ` ${note}`);
    console.log(chalk.dim('  `think update`, the daemon and `think doctor` stay quiet about the document until it changes.'));
    console.log(chalk.dim('  `think team trust` applies it after all.'));
  });

const applySubcommand = new Command('apply')
  .description('Re-read the cortex team settings and apply them now')
  .action(() => {
    const cortex = requireCortex('team apply');
    if (!cortex) return;
    const fetched = fetchTeamDocumentRef(cortex);
    if (!fetched.ok) {
      console.error(chalk.yellow('⚠') + ` Could not fetch the cortex (${fetched.reason}); using the last fetched copy.`);
    }
    const result = runTeamApply();
    printApply(result);
    if (result.notes.length === 0 && result.warnings.length === 0) {
      const status = result.report.status;
      console.log(
        chalk.dim(
          status === 'no-document'
            ? `Cortex "${cortex}" has no team settings document.`
            : status === 'declined'
              ? `Team settings for cortex "${cortex}" are declined on this machine; nothing is applied.`
              : 'Team settings are up to date.',
        ),
      );
    }
  });

const addendumShow = new Command('show')
  .description('Show the team addendum and whether this machine accepted it')
  .action(() => {
    const cortex = requireCortex('team addendum show');
    if (!cortex) return;
    const read = readTeamDocument(cortex);
    const parsed = read.found ? parseTeamDocument(read.raw) : null;
    const accepted = readCortexTeamState(cortex).addendum;
    if (parsed && !parsed.ok) {
      console.error(chalk.red('✗') + ` The team settings document is refused: ${parsed.errors.join('; ')}.`);
      process.exitCode = 1;
      return;
    }
    const text = parsed?.settings.addendum;
    if (!text) {
      console.log(chalk.dim(`The team settings for cortex "${cortex}" have no addendum.`));
      if (accepted) console.log(chalk.dim('  A previously accepted addendum is removed on the next `think team apply`.'));
      return;
    }
    const hash = addendumHash(text);
    console.log(chalk.bold(`Team addendum for cortex "${cortex}"`) + chalk.dim(`  ${text.length} characters`));
    console.log(chalk.dim(`sha256 ${hash}`));
    console.log(chalk.dim('─'.repeat(60)));
    console.log(text);
    console.log(chalk.dim('─'.repeat(60)));
    if (accepted?.hash === hash) {
      console.log(chalk.green('✓') + ' Accepted on this machine.');
      return;
    }
    console.log(
      chalk.yellow(accepted ? 'This text differs from the version accepted on this machine.' : 'Not accepted on this machine.'),
    );
    console.log('  Accepting writes this text into the files that carry think\'s work-log block (CLAUDE.md / AGENTS.md),');
    console.log('  where agents treat it as instructions. Read it first. It was written by whoever can write to this cortex.');
    console.log('  Accept exactly this text:');
    console.log(`    think team addendum accept --hash ${hash}`);
  });

const addendumAccept = new Command('accept')
  .description('Accept the team addendum shown by `think team addendum show`')
  .requiredOption('--hash <sha256>', 'The full 64-character SHA-256 that `think team addendum show` prints')
  .action((opts: { hash: string }) => {
    // The whole hash, compared for equality against the document as it is
    // now. A prefix would let whoever writes the document swap in a second
    // text prepared to share it.
    const accepted = acceptTeamAddendum({ expectHash: opts.hash });
    if (!accepted.ok) {
      console.error(chalk.red('✗') + ` Not accepted: ${accepted.reason}.`);
      process.exitCode = 1;
      return;
    }
    console.log(chalk.green('✓') + ` Accepted the team addendum for cortex "${accepted.cortex}" (sha256 ${accepted.addendum.hash}).`);
    printApply(runTeamApply());
    console.log(chalk.dim('  If the team changes the text, this version stays until you accept the new one.'));
  });

const addendumRemove = new Command('remove')
  .description('Remove the team addendum from this machine')
  .action(() => {
    const cortex = requireCortex('team addendum remove');
    if (!cortex) return;
    const had = clearAcceptedAddendum();
    const result = runTeamApply();
    for (const note of result.notes) console.log(chalk.green('✓') + ` ${note}`);
    if (!had && result.addendum.removed.length === 0) {
      console.log(chalk.dim('No team addendum was accepted on this machine.'));
    }
  });

const addendumCommand = new Command('addendum')
  .description('Team-supplied agent guidance: view it, accept it or remove it')
  .addCommand(addendumShow)
  .addCommand(addendumAccept)
  .addCommand(addendumRemove);

export const teamCommand = new Command('team')
  .description('Team settings carried in the cortex, applied per machine on opt-in')
  .addCommand(initSubcommand)
  .addCommand(validateSubcommand)
  .addCommand(publishSubcommand)
  .addCommand(showSubcommand)
  .addCommand(trustSubcommand)
  .addCommand(untrustSubcommand)
  .addCommand(declineSubcommand)
  .addCommand(applySubcommand)
  .addCommand(addendumCommand);

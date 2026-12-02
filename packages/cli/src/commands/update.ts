import fs from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import { execFileSync } from 'node:child_process';
import chalk from 'chalk';
import { recordHealAction } from '../lib/heal-summary.js';
import { parseVersion, comparePrecedence, prereleaseTag } from '../lib/semver-compare.js';

/** Directory of the globally installed `@openthink/think` package, or null. */
function getGlobalPackageRoot(): string | null {
  try {
    const npmRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf-8' }).trim();
    const root = path.join(npmRoot, '@openthink/think');
    return fs.existsSync(path.join(root, 'package.json')) ? root : null;
  } catch {
    return null;
  }
}

function getInstalledVersion(): string | null {
  try {
    const root = getGlobalPackageRoot();
    if (!root) return null;
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

/**
 * Check that the installed package can actually run as `think` (#132): the
 * file its `bin.think` entry names exists inside the package, and the global
 * `think` shim npm links next to the prefix exists (a dangling symlink counts
 * as missing). Returns the problems found, empty when the install looks
 * whole. A check that cannot be made (no `bin` field, an npm root laid out in
 * a way we don't recognise) is skipped rather than reported.
 */
function findInstallProblems(root: string): string[] {
  const problems: string[] = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
    const entry = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.think;
    if (typeof entry === 'string' && !fs.existsSync(path.join(root, entry))) {
      problems.push(`the package's entry point (${entry}) is missing`);
    }
  } catch {
    problems.push('the package.json could not be read');
  }
  // <prefix>/lib/node_modules on POSIX (shim at <prefix>/bin/think),
  // <prefix>/node_modules on Windows (shim at <prefix>/think.cmd).
  const npmRoot = path.dirname(path.dirname(root));
  let shim: string | null = null;
  if (path.basename(npmRoot) === 'node_modules') {
    if (process.platform === 'win32') {
      shim = path.join(path.dirname(npmRoot), 'think.cmd');
    } else if (path.basename(path.dirname(npmRoot)) === 'lib') {
      shim = path.join(path.dirname(path.dirname(npmRoot)), 'bin', 'think');
    }
  }
  if (shim && !fs.existsSync(shim)) {
    problems.push(`the \`think\` command (${shim}) is missing`);
  }
  return problems;
}

function legacyOpenThinkInstalled(): boolean {
  try {
    const npmRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf-8' }).trim();
    return fs.existsSync(path.join(npmRoot, 'open-think', 'package.json'));
  } catch {
    return false;
  }
}

/**
 * The version a dist-tag points at: `latest` by default, or a prerelease
 * channel such as `rc`. Null when the lookup fails (offline, npm erroring,
 * or a tag that was never published).
 */
function getPublishedVersion(tag = 'latest'): string | null {
  const spec = tag === 'latest' ? '@openthink/think' : `@openthink/think@${tag}`;
  try {
    const v = execFileSync('npm', ['view', spec, 'version'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return v || null;
  } catch {
    return null;
  }
}

export const updateCommand = new Command('update')
  .description('Update think to the latest version (restarts the daemon if needed)')
  .action(async () => {
    console.log(chalk.cyan('Checking for updates...'));

    const before = getInstalledVersion();
    const latest = getPublishedVersion();

    // Inspect the daemon BEFORE any install touches disk (#91). This loads
    // the daemon-client modules into memory now; after `npm install -g`
    // replaces dist/, in-process imports from this (old) CLI are unsafe —
    // the bundle's chunk names are content-hashed, so a post-install import
    // can fail or mix old and new code. Anything daemon-related that runs
    // after the install goes through `restartDaemonViaBin`, which shells out
    // to the freshly installed entry point instead.
    const { inspectDaemon, needsDaemonRestart, restartDaemonViaBin } =
      await import('../lib/daemon-drift.js');
    // Same hazard applies to refreshing managed blocks (AGT-1306): this
    // process's copy of the refresh logic embeds whatever template was
    // loaded before the install, so it must never run in-process here.
    // `refreshBlocksViaBin` shells out to the freshly installed entry point
    // instead, exactly like `restartDaemonViaBin` above.
    const { refreshBlocksViaBin } = await import('../lib/block-refresh.js');
    const { describeRecallChange } = await import('../lib/recall-mode.js');
    const daemon = await inspectDaemon();

    // Bring the resident daemon onto `target` (the version now on disk) if it
    // is serving anything else. The daemon keeps old code in memory across
    // package upgrades, and recall/sync run daemon-side — without a restart
    // the user updates but does not get the update (#91).
    const syncDaemon = (target: string | null): void => {
      if (!needsDaemonRestart(daemon, target)) return;
      const pkgRoot = getGlobalPackageRoot();
      if (!pkgRoot || !target) return;
      const runningLabel = daemon.version ?? 'an older version';
      const result = restartDaemonViaBin(pkgRoot);
      if (result.ok) {
        console.log(chalk.green('✓') + ` Daemon restarted (was serving ${runningLabel}, now ${target}).`);
      } else {
        console.error(chalk.yellow('⚠') + ` Daemon is still running ${runningLabel} — restart it to pick up ${target}:`);
        console.error(chalk.dim('    think daemon stop && think daemon start'));
      }
    };

    // Refresh every registered managed block (AGT-1305 registry) from
    // whatever template is on disk right now. A direct `npm install -g`
    // (bypassing `think update`) can leave the package current but every
    // CLAUDE.md/AGENTS.md block stale — this heals that on the next
    // `think update` call regardless of which branch below runs (AC3).
    const refreshBlocks = (): void => {
      const pkgRoot = getGlobalPackageRoot();
      if (!pkgRoot) return;
      const result = refreshBlocksViaBin(pkgRoot);
      if (!result.ok) {
        console.error(chalk.yellow('⚠') + ` Could not refresh managed blocks: ${result.error}`);
        return;
      }
      if (result.refreshed.length > 0) {
        // A retro block is removed rather than rewritten (retros were
        // retired in 4.0, AGT-2864), so those are counted apart. Counted by
        // length, not by path: one file can hold a work-log block and a
        // retro block, and then its path is in `refreshed` twice.
        const m = result.removed?.length ?? 0;
        const n = result.refreshed.length - m;
        if (n > 0) console.log(chalk.green('✓') + ` Refreshed ${n} managed block${n === 1 ? '' : 's'}.`);
        if (m > 0) {
          console.log(chalk.green('✓') + ` Removed the retro block from ${m} file${m === 1 ? '' : 's'} (retros were retired in 4.0).`);
        }
        recordHealAction('refreshedBlocks', result.refreshed.length); // AGT-1307
      }
      for (const failure of result.failures) {
        console.error(chalk.yellow('⚠') + ` Could not refresh the managed block in ${failure.path}: ${failure.reason}`);
      }
      // The recall paragraph tells agents how context reaches them, so a
      // refresh that changed it is said out loud, with the reason
      // (think-cli#126). Quiet when the paragraph did not change.
      for (const change of result.recall ?? []) {
        console.log(chalk.yellow('!') + ` ${describeRecallChange(change)}`);
      }
      // Team settings (think-cli#123) are applied by the same child process.
      for (const note of result.team?.notes ?? []) {
        console.log(chalk.green('✓') + ` ${note}`);
      }
      for (const warning of result.team?.warnings ?? []) {
        console.error(chalk.yellow('⚠') + ` ${warning}`);
      }
    };

    // `latest` below is the `latest` DIST-TAG, not the highest published
    // version: publish.yml routes a prerelease to its own tag (`rc` for
    // `3.0.0-rc.1`), so on a canary machine the installed version is ahead
    // of `latest` and installing `@latest` would be a downgrade. hivedb's
    // managed block runs `think update` once per agent session, so that
    // downgrade would undo the canary within minutes (AGT-1324).
    const beforeParsed = parseVersion(before);
    const latestParsed = parseVersion(latest);

    // Release-candidate channel (AGT-2841). A prerelease install follows the
    // dist-tag it was published under (`rc` for `4.0.0-rc.1`) as well as
    // `latest`, and the target is whichever of the two is higher: `rc.2`
    // when that is the newest, the full release once one outranks the
    // channel. A release install never looks at a prerelease tag, so it is
    // never moved onto a release candidate. A channel lookup that fails or
    // answers something unparsable is ignored and `latest` alone decides,
    // which is the behaviour before this channel existed.
    const channelTag = beforeParsed ? prereleaseTag(beforeParsed) : null;
    const channelVersion = channelTag ? getPublishedVersion(channelTag) : null;
    const channelParsed = parseVersion(channelVersion);
    const followChannel =
      channelParsed !== null &&
      channelParsed.prerelease.length > 0 &&
      (latestParsed === null || comparePrecedence(channelParsed, latestParsed) > 0);
    // What this run compares against and installs: the channel's exact
    // version when it wins (pinned, so npm cannot resolve a stale cached
    // tag), otherwise the `latest` tag exactly as before.
    const target = followChannel ? channelVersion : latest;
    const targetParsed = followChannel ? channelParsed : latestParsed;
    const targetSpec = followChannel ? `@openthink/think@${channelVersion}` : '@openthink/think@latest';
    const targetLabel = followChannel ? `the ${channelTag} channel` : 'latest';

    if (before && target && before === target) {
      console.log(chalk.dim(`Already up to date (@openthink/think@${before}).`));
      // A previous update (or a direct `npm install -g`) may have left the
      // daemon behind even though the package itself is current — heal that
      // drift here so re-running `think update` is always sufficient.
      syncDaemon(before);
      refreshBlocks();
      return;
    }

    // Unparsable registry answer: `npm view` succeeded but returned
    // something that is not a version, so there is no version to compare
    // against and no target worth installing. Say so and heal what we can,
    // rather than installing a tag we cannot reason about. (A registry
    // lookup that *failed* leaves `latest` null and falls through to the
    // install below — that is the offline/unknown case, unchanged.) Echoed
    // through JSON.stringify: this is the one version string that reached
    // us without passing the parser, so quote-and-escape it rather than let
    // registry bytes emit raw control/ANSI sequences into the warning.
    if (!followChannel && latest !== null && latestParsed === null) {
      console.error(
        chalk.yellow('⚠') +
          ` The registry reported an unrecognizable latest version (${JSON.stringify(latest)}) — not installing anything.`,
      );
      syncDaemon(before);
      refreshBlocks();
      return;
    }

    // Shared tail of the two "install nothing, keep what is here" branches
    // below: point at the dist-tag the install appears to track (`rc` for
    // `3.0.0-rc.1`, derived the way publish.yml derives it) so a deliberate
    // refresh is one copy-paste away, then run the same heal wiring as the
    // already-up-to-date path — nothing was installed, but the daemon or a
    // managed block can still be stale.
    const keepInstalled = (): void => {
      console.log(chalk.dim(`  Reinstall with \`npm install -g @openthink/think@${channelTag ?? before}\` to refresh.`));
      syncDaemon(before);
      refreshBlocks();
    };

    // Installed version is genuinely newer than the target (a prerelease
    // canary ahead of `latest` and of its channel, or a local build) — keep it. An unparsable INSTALLED version
    // deliberately does not land here: an unknown install is the one case
    // where `@latest` is the best answer available, which is also today's
    // behaviour.
    if (beforeParsed && targetParsed && comparePrecedence(beforeParsed, targetParsed) > 0) {
      console.log(chalk.dim(`Installed @openthink/think@${before} is ahead of ${targetLabel} (${target}) — keeping it.`));
      keepInstalled();
      return;
    }

    // Registry lookup failed outright (offline, or npm erroring) *and* the
    // install is a prerelease. `npm install -g @openthink/think@latest`
    // would then resolve `latest` from npm's local cache, which on a canary
    // machine is exactly the downgrade this command must never perform — and
    // unlike the branches above there is no version to compare against, so
    // the only safe answer is to leave the prerelease alone. A release
    // install with an unknown `latest` still falls through to the install
    // below: that is the unchanged offline behaviour.
    if (target === null && beforeParsed && beforeParsed.prerelease.length > 0) {
      console.error(
        chalk.yellow('⚠') +
          ` Could not check the registry, so keeping the prerelease install @openthink/think@${before} rather than risk a downgrade.`,
      );
      keepInstalled();
      return;
    }

    // `--prefer-online` forces npm to check the registry for fresh tag metadata
    // instead of trusting a potentially stale local cache. Without it, npm can
    // silently no-op on `@latest` when its cached latest tag is behind.
    // Every failure below ends the same way (#132): say what is wrong, give
    // the one command that recovers, and exit non-zero so a script or agent
    // running `think update` notices instead of carrying on.
    const recoveryCommand = `npm install -g ${targetSpec}`;
    const failUpdate = (lines: string[]): void => {
      for (const line of lines) console.error(line);
      console.error(chalk.dim(`  To recover, run: ${recoveryCommand}`));
      process.exitCode = 1;
    };

    try {
      execFileSync('npm', ['install', '-g', '--prefer-online', targetSpec], {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stderr = String((err as { stderr?: unknown } | null)?.stderr ?? '');
      // npm's own error code (ENOTEMPTY, ETIMEDOUT, EACCES…) is the most
      // useful single line of its output; show it when there is one.
      const npmCode = `${stderr}\n${message}`.match(/npm (?:ERR!|error) code ([A-Z0-9_]+)/)?.[1];
      // A failed install can still have removed the old copy, which leaves
      // no `think` at all. Check, so that case is said out loud.
      const left = getInstalledVersion();
      const lines = [
        chalk.red('✗') + ` Update failed: npm install did not complete${npmCode ? ` (${npmCode})` : ''}.`,
      ];
      if (!left) {
        lines.push(
          chalk.red('✗') +
            (before
              ? ' think is no longer installed: the failed install removed the previous copy.'
              : ' think is not installed globally.'),
        );
      } else if (left !== before) {
        lines.push(chalk.yellow('⚠') + ` The install was left part-way: @openthink/think@${left} is on disk.`);
      }
      // Read before the recovery command: rerunning it as-is hits EACCES again.
      if (message.includes('EACCES') || stderr.includes('EACCES')) {
        lines.push(chalk.dim('  You may need to run with sudo or fix npm permissions.'));
      }
      failUpdate(lines);
      return;
    }

    // Verify the install actually landed. npm can exit 0 while doing nothing
    // if its cache thinks the current install satisfies `@latest`, and a
    // reported run (#132) exited 0 with nothing installed at all.
    const after = getInstalledVersion();
    const afterRoot = after ? getGlobalPackageRoot() : null;
    const problems = afterRoot ? findInstallProblems(afterRoot) : [];
    if (!after) {
      failUpdate([
        chalk.red('✗') + ' Update failed: npm reported success, but @openthink/think is not installed.',
      ]);
    } else if (problems.length > 0) {
      failUpdate([
        chalk.red('✗') + ` Update incomplete: @openthink/think@${after} is on disk, but ${problems.join(' and ')}.`,
      ]);
    } else if (target && after === target) {
      console.log(chalk.green('✓') + ` Updated to @openthink/think@${after}`);
      syncDaemon(after);
    } else if (before && after !== before) {
      console.log(chalk.green('✓') + ` Updated to @openthink/think@${after}${target ? chalk.dim(` (registry says ${targetLabel} is ${target})`) : ''}`);
      syncDaemon(after);
    } else if (target && after !== target) {
      failUpdate([
        chalk.red('✗') + ` Update failed: npm reported success but installed version is ${after}, expected ${target}.`,
        chalk.dim(`  If that keeps happening, clear npm's cache first: npm cache clean --force`),
      ]);
    } else {
      console.log(chalk.dim(`Installed version: @openthink/think@${after} (could not verify against registry).`));
    }

    // Refresh managed blocks only from a whole install: the refresh runs the
    // installed entry point, which a missing package or a missing entry file
    // cannot do.
    if (after && problems.length === 0) refreshBlocks();

    if (legacyOpenThinkInstalled()) {
      console.error(
        chalk.yellow('⚠') +
          ' Detected legacy `open-think` global install alongside `@openthink/think`.',
      );
      console.error(chalk.dim('  Run `npm uninstall -g open-think` to avoid two `think` binaries on PATH.'));
    }
  });

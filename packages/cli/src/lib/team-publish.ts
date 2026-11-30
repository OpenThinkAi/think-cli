/**
 * Store a team settings document in the active cortex (think-cli#123).
 *
 * Publishing needs nothing more than write access to the cortex's storage,
 * which every peer has. There is no owner check here because there is nothing
 * to check against; the protection is on the reading side (`team-settings.ts`:
 * opt-in trust, the allow-list schema, the pinned addendum).
 *
 *  - git: commits `<cortex>/team.json` on top of the REMOTE tip of the
 *    cortex's branch and pushes that commit. Built with plumbing in a scratch
 *    index, so the local branch ref, the index and the working tree that the
 *    daemon time-shares are never touched; the daemon's pull loop picks the
 *    commit up like any other peer's.
 *  - fs: writes `<cortex.fs.path>/<cortex>/team.json` atomically.
 *  - hub: not supported; the hub protocol carries memory lines only.
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfig } from './config.js';
import { safeGitEnv } from './git.js';
import { getRepoPath, sanitizeName } from './paths.js';
import { TEAM_DOCUMENT_FILE, parseTeamDocument } from './team-settings.js';

export type PublishResult =
  | { ok: true; backend: 'git' | 'fs'; location: string }
  | { ok: false; reason: string };

function git(args: string[], opts: { input?: string; env?: NodeJS.ProcessEnv } = {}): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=', ...args], {
    cwd: getRepoPath(),
    encoding: 'utf-8',
    input: opts.input,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...safeGitEnv(), ...opts.env },
    // An unreachable remote must not hang `think team publish` / `apply`.
    timeout: 60_000,
    windowsHide: true,
  }).trim();
}

function assertSafeBranch(name: string): void {
  if (!name || name.startsWith('-') || /[\s~^:?*[\\]|\.\./.test(name)) {
    throw new Error(`"${name}" is not a usable cortex branch name`);
  }
}

/** The last non-empty line of an error: for a failed git command, the line that says why. */
function lastLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.split('\n').map((line) => line.trim()).filter(Boolean).slice(-1)[0] ?? 'unknown error';
}

function publishToGit(cortex: string, content: string): PublishResult {
  assertSafeBranch(cortex);
  const stagedPath = `${cortex}/${TEAM_DOCUMENT_FILE}`;
  const remoteRef = `refs/remotes/origin/${cortex}`;
  const location = `origin/${cortex}:${stagedPath}`;

  // A push can lose a race with another peer's memory push; rebuild on the
  // new tip and try again.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      git(['fetch', 'origin', '--', cortex]);
    } catch (err) {
      return { ok: false, reason: `could not fetch the cortex branch: ${lastLine(err)}` };
    }
    let tip: string;
    try {
      tip = git(['rev-parse', '--verify', '--quiet', remoteRef]);
    } catch {
      return { ok: false, reason: `cortex "${cortex}" has no branch on the remote yet; run \`think cortex sync\` first` };
    }

    const scratchIndex = path.join(os.tmpdir(), `think-team-${randomBytes(8).toString('hex')}.idx`);
    const env = { GIT_INDEX_FILE: scratchIndex };
    let commit: string;
    try {
      const blob = git(['hash-object', '-w', '--stdin'], { input: content });
      git(['read-tree', `${tip}^{tree}`], { env });
      git(['update-index', '--add', '--cacheinfo', `100644,${blob},${stagedPath}`], { env });
      const tree = git(['write-tree'], { env });
      // Same content already published: nothing to commit.
      if (tree === git(['rev-parse', `${tip}^{tree}`])) return { ok: true, backend: 'git', location };
      commit = git(['commit-tree', tree, '-p', tip, '-m', 'think: update team settings']);
    } catch (err) {
      return { ok: false, reason: `could not build the commit: ${lastLine(err)}` };
    } finally {
      fs.rmSync(scratchIndex, { force: true });
    }

    try {
      git(['push', 'origin', `${commit}:refs/heads/${cortex}`]);
    } catch (err) {
      if (attempt < 3) continue;
      return { ok: false, reason: `the push was rejected: ${lastLine(err)}` };
    }
    try {
      git(['fetch', 'origin', '--', cortex]);
    } catch {
      // The push landed; the next fetch (the daemon's, or `think team apply`) shows it locally.
    }
    return { ok: true, backend: 'git', location };
  }
  return { ok: false, reason: 'the push kept losing a race with other writers; try again' };
}

function publishToFs(root: string, cortex: string, content: string): PublishResult {
  const dir = path.join(root, sanitizeName(cortex));
  const target = path.join(dir, TEAM_DOCUMENT_FILE);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${TEAM_DOCUMENT_FILE}.tmp-${process.pid}-${Date.now()}`);
    fs.writeFileSync(tmp, content, 'utf-8');
    fs.renameSync(tmp, target);
  } catch (err) {
    return { ok: false, reason: `could not write ${target}: ${lastLine(err)}` };
  }
  return { ok: true, backend: 'fs', location: target };
}

/**
 * Validate `content` and store it as the team document of `cortex`. A
 * document this think would refuse is never published.
 */
export function publishTeamDocument(cortex: string, content: string): PublishResult {
  const parsed = parseTeamDocument(content);
  if (!parsed.ok) return { ok: false, reason: `the document is not valid: ${parsed.errors.join('; ')}` };

  const config = getConfig();
  if (config.cortex?.fs?.path) return publishToFs(config.cortex.fs.path, cortex, content);
  if (config.cortex?.repo) return publishToGit(cortex, content);
  if (config.cortex?.hub?.url) {
    return { ok: false, reason: 'the hub backend does not carry team settings; use a git or fs backed cortex' };
  }
  return { ok: false, reason: 'no sync backend is configured (`think cortex setup`)' };
}

/** Best-effort refresh of the remote-tracking ref, for `think team apply`. Git backend only. */
export function fetchTeamDocumentRef(cortex: string): { ok: boolean; reason?: string } {
  let config;
  try {
    config = getConfig();
  } catch {
    return { ok: false, reason: 'could not read local config' };
  }
  if (config.cortex?.fs?.path || !config.cortex?.repo) return { ok: true };
  try {
    assertSafeBranch(cortex);
    git(['fetch', 'origin', '--', cortex]);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: lastLine(err) };
  }
}

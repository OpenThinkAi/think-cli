/**
 * checkForeignGuidance (think-cli#123): think guidance in CLAUDE.md /
 * AGENTS.md outside think's markers is reported, and ordinary docs are not.
 *
 * Files are injected, so nothing here reads HOME, cwd or the block registry.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildBlock, buildRetroBlock } from '../../../src/commands/init.js';
import {
  checkForeignGuidance,
  findForeignGuidance,
  FOREIGN_GUIDANCE_CHECK_ID,
} from '../../../src/lib/doctor/foreign-guidance.js';
import { buildAddendumBlock } from '../../../src/lib/team-addendum.js';

function check(files: Record<string, string>) {
  return checkForeignGuidance({
    files: Object.keys(files),
    readFile: (filePath) => files[filePath] ?? null,
  });
}

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..', '..');

describe('checkForeignGuidance (think-cli#123)', () => {
  it('passes on a file that only carries think\'s own managed blocks', () => {
    const content = [
      '# My project',
      '',
      'Build with `bun run build`.',
      '',
      buildBlock(false),
      buildAddendumBlock('engineering', 'Always run `think recall` before starting a task.', 'a'.repeat(64)),
      buildRetroBlock('my-repo'),
    ].join('\n');
    const result = check({ '/repo/CLAUDE.md': content });
    expect(result).toEqual({
      id: FOREIGN_GUIDANCE_CHECK_ID,
      status: 'pass',
      detail: "No think guidance outside think's managed markers in 1 CLAUDE.md / AGENTS.md file.",
      fixable: false,
    });
  });

  it('does not warn on docs that mention think in passing', () => {
    const content = [
      '# Project notes',
      '',
      'We use think for shared memory; see the wiki.',
      'You do not need to run `think recall` by hand, the hook does it.',
      "Don't run `think recall` before every task.",
      '',
      '## Think before you code',
      '',
      'Plan first.',
      '',
      'The CLI has commands such as `think sync` and `think recall`.',
      '',
      '## Work logging',
      '',
      'Write a line in CHANGELOG.md for every change.',
      '',
      '```sh',
      'think recall "release process"',
      '# always run this first',
      'think sync "done"',
      '```',
      '',
      '## Team context',
      '',
      'Ask in #eng before touching billing.',
    ].join('\n');
    expect(findForeignGuidance('/repo/CLAUDE.md', content)).toEqual([]);
    expect(check({ '/repo/CLAUDE.md': content }).status).toBe('pass');
  });

  it('this repository\'s own CLAUDE.md does not warn', () => {
    const claude = path.join(REPO_ROOT, 'CLAUDE.md');
    const content = fs.readFileSync(claude, 'utf-8');
    expect(findForeignGuidance(claude, content)).toEqual([]);
  });

  it('reports a wrapper-written section that names think or its commands', () => {
    const content = [
      '# Project',
      '',
      buildBlock(false),
      '',
      '# Team Context',
      '',
      'Before any task, run `think recall "<topic>"` and read the result.',
      '',
      '## think',
      '',
      'Shared memory lives in the engineering cortex.',
      '',
      '### Using `think sync`',
      '',
      'Log after every commit.',
    ].join('\n');
    const findings = findForeignGuidance('/repo/CLAUDE.md', content);
    expect(findings.map((f) => f.text)).toEqual([
      '# Team Context',
      'Before any task, run `think recall "<topic>"` and read the result.',
      '## think',
      '### Using `think sync`',
    ]);
    // Line numbers are the file's own, managed block included.
    const lines = content.split('\n');
    for (const finding of findings) expect(lines[finding.line - 1].trim()).toBe(finding.text);

    const result = check({ '/repo/CLAUDE.md': content });
    expect(result.status).toBe('warn');
    expect(result.fixable).toBe(false);
    expect(result.detail).toContain("4 pieces of think guidance outside think's managed markers");
    expect(result.detail).toContain('/repo/CLAUDE.md:');
    expect(result.detail).toContain('think does not edit this text');
  });

  it('reports a legacy unscoped Work Logging block left beside the managed one', () => {
    const content = [
      '# Work Logging',
      '',
      '**After every commit**, run `think sync "<summary>"`.',
      '',
      buildBlock(false),
    ].join('\n');
    const findings = findForeignGuidance('/home/me/.claude/CLAUDE.md', content);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ line: 1, text: '# Work Logging' });
  });

  it('skips unreadable files and caps the findings it prints', () => {
    const many = Array.from({ length: 6 }, (_, i) => `## think ${['cli', 'memory', 'setup', 'usage', 'rules', 'workflow'][i]}`).join('\n\n');
    const result = checkForeignGuidance({
      files: ['/gone/CLAUDE.md', '/repo/AGENTS.md'],
      readFile: (filePath) => (filePath === '/repo/AGENTS.md' ? many : null),
    });
    expect(result.status).toBe('warn');
    expect(result.detail).toContain('6 pieces');
    expect(result.detail).toContain('and 2 more');
  });

  it('does not hide the rest of a file behind a BEGIN marker with no END', () => {
    const block = buildBlock(false);
    const beginOnly = block.slice(0, block.indexOf('\n'));
    const content = [beginOnly, '', '# Team Context', '', 'Run `think recall` first.'].join('\n');
    expect(findForeignGuidance('/repo/CLAUDE.md', content).length).toBeGreaterThan(0);
  });
});

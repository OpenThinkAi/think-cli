/**
 * checkForeignGuidance (think-cli#123): think guidance in CLAUDE.md /
 * AGENTS.md outside think's markers is reported, and ordinary docs are not.
 *
 * Files are injected, so nothing here reads HOME, cwd or the block registry.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildBlock, RETRO_UPSERT } from '../../../src/commands/init.js';
import {
  acknowledgeForeignGuidance,
  checkForeignGuidance,
  findForeignGuidance,
  foreignGuidanceAcksPath,
  guidanceHash,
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
      buildBlock(false, 'cli'),
      buildAddendumBlock('engineering', 'Always run `think recall` before starting a task.', 'a'.repeat(64)),
      // A retro block an earlier version wrote (retros were retired in 4.0).
      `${RETRO_UPSERT.beginMarker}\n# Iterative Learning\n\nRun think brief --context my-repo at task start.\n${RETRO_UPSERT.endMarker}\n`,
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

  it('strips control characters from a flagged line before showing it', () => {
    // A cloned repo's CLAUDE.md is untrusted; its text must not drive the terminal.
    const result = check({ '/repo/CLAUDE.md': '# think sync \u001b[2J\u001b]0;owned\u0007 notes\n\nRun `think recall` first.\n' });
    expect(result.status).toBe('warn');
    expect(result.detail).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it('reports a wrapper-written section that names think or its commands', () => {
    const content = [
      '# Project',
      '',
      buildBlock(false, 'cli'),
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
    expect(result.detail).toContain('`think doctor --ack foreign-guidance` accepts it until that text changes');
    expect(result.detail).toContain('think does not edit it');
  });

  it('reports a legacy unscoped Work Logging block left beside the managed one', () => {
    const content = [
      '# Work Logging',
      '',
      '**After every commit**, run `think sync "<summary>"`.',
      '',
      buildBlock(false, 'cli'),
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

  it('acknowledged guidance stops warning until the flagged text changes', () => {
    const file = '/home/me/.claude/CLAUDE.md';
    const written = ['# Context Recall', '', 'Before any task, run `think recall "<topic>"`.'].join('\n');
    const files: Record<string, string> = { [file]: written, '/repo/CLAUDE.md': '# Project\n' };
    const options = { files: Object.keys(files), readFile: (p: string) => files[p] ?? null };
    fs.rmSync(foreignGuidanceAcksPath(), { force: true });

    expect(checkForeignGuidance(options).status).toBe('warn');

    expect(acknowledgeForeignGuidance(options)).toEqual({ files: 1, findings: 2 });
    expect(JSON.parse(fs.readFileSync(foreignGuidanceAcksPath(), 'utf-8'))).toEqual({
      [file]: guidanceHash(findForeignGuidance(file, written)),
    });
    const acknowledged = checkForeignGuidance(options);
    expect(acknowledged.status).toBe('pass');
    expect(acknowledged.detail).toBe(
      "No new think guidance outside think's managed markers in 2 CLAUDE.md / AGENTS.md files (1 file with acknowledged guidance).",
    );

    // Moving the section keeps the acknowledgement: the flagged text is the same.
    files[file] = `# Preface\n\nNotes.\n\n${written}`;
    expect(checkForeignGuidance(options).status).toBe('pass');

    // Changing a flagged line, or adding one, brings the warning back for that file.
    files[file] = written.replace('Before any task', 'Before every single task');
    const changed = checkForeignGuidance(options);
    expect(changed.status).toBe('warn');
    expect(changed.detail).toContain('Before every single task');

    files[file] = `${written}\n\n## think sync rules\n`;
    expect(checkForeignGuidance(options).status).toBe('warn');

    // Acknowledging again replaces the record; a file with nothing flagged drops out.
    files[file] = '# Nothing here\n';
    expect(acknowledgeForeignGuidance(options)).toEqual({ files: 0, findings: 0 });
    expect(JSON.parse(fs.readFileSync(foreignGuidanceAcksPath(), 'utf-8'))).toEqual({});
    fs.rmSync(foreignGuidanceAcksPath(), { force: true });
  });

  it('an acknowledgement covers its own file only', () => {
    const a = '# Team Context\n\nRun `think recall` first.\n';
    const files: Record<string, string> = { '/a/CLAUDE.md': a, '/b/CLAUDE.md': a };
    const result = checkForeignGuidance({
      files: Object.keys(files),
      readFile: (p) => files[p] ?? null,
      acks: { '/a/CLAUDE.md': guidanceHash(findForeignGuidance('/a/CLAUDE.md', a)) },
    });
    expect(result.status).toBe('warn');
    expect(result.detail).toContain('/b/CLAUDE.md:1');
    expect(result.detail).not.toContain('/a/CLAUDE.md');
  });

  it('does not hide the rest of a file behind a BEGIN marker with no END', () => {
    const block = buildBlock(false, 'cli');
    const beginOnly = block.slice(0, block.indexOf('\n'));
    const content = [beginOnly, '', '# Team Context', '', 'Run `think recall` first.'].join('\n');
    expect(findForeignGuidance('/repo/CLAUDE.md', content).length).toBeGreaterThan(0);
  });
});

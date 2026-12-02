/**
 * think-cli#122 — the curation glossary in write-time compaction: the
 * daemon's loader (`compaction.glossaryPath`, else THINK_CURATION_GLOSSARY)
 * and the glossary block in the compaction prompt.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ENV_CURATION_GLOSSARY } from '../../../src/lib/curation-glossary.js';
import {
  _resetCompactionGlossaryCacheForTests,
  getCompactionGlossaryEntries,
} from '../../../src/daemon/compaction/glossary.js';
import { buildCompactionMessages, COMPACTION_SYSTEM_PROMPT } from '../../../src/daemon/compaction/prompt.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'think-compaction-glossary-'));
  _resetCompactionGlossaryCacheForTests();
});

afterEach(() => {
  _resetCompactionGlossaryCacheForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeGlossary(text: string, name = 'glossary.txt'): string {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, text);
  return p;
}

describe('compaction glossary', () => {
  it('prefers compaction.glossaryPath over the env var', () => {
    const fromConfig = writeGlossary('ECP = from config\n', 'a.txt');
    const fromEnv = writeGlossary('ECP = from env\n', 'b.txt');
    const warnings: string[] = [];
    const env = { [ENV_CURATION_GLOSSARY]: fromEnv };
    expect(getCompactionGlossaryEntries(fromConfig, (m) => warnings.push(m), env)).toEqual([
      { term: 'ECP', expansion: 'from config' },
    ]);
    expect(getCompactionGlossaryEntries(undefined, (m) => warnings.push(m), env)).toEqual([
      { term: 'ECP', expansion: 'from env' },
    ]);
    expect(warnings).toEqual([]);
  });

  it('warns once and returns no entries when the file is unreadable', () => {
    const warnings: string[] = [];
    const missing = path.join(tmpDir, 'missing.txt');
    for (let i = 0; i < 3; i++) {
      expect(getCompactionGlossaryEntries(missing, (m) => warnings.push(m), {})).toEqual([]);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^compaction\.glossaryPath: cannot read .*missing\.txt: no such file; compacting without a glossary$/);
  });

  it('reports skipped lines once per load and re-reads when the file changes', () => {
    const p = writeGlossary('ECP = Edge Control Plane\nbad\n');
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    expect(getCompactionGlossaryEntries(p, warn, {})).toHaveLength(1);
    expect(getCompactionGlossaryEntries(p, warn, {})).toHaveLength(1);
    expect(warnings).toEqual(['compaction.glossaryPath: skipped 1 glossary line: line 2 (no "=" separator)']);

    fs.writeFileSync(p, 'ECP = Edge Control Plane\nSLO = Service level objective\n');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(p, future, future);
    expect(getCompactionGlossaryEntries(p, warn, {}).map((e) => e.term)).toEqual(['ECP', 'SLO']);
    expect(warnings).toHaveLength(1);
  });

  it('adds only matching entries to the compaction user message, leaving the system prompt alone', () => {
    const glossary = [
      { term: 'ECP', expansion: 'Edge Control Plane' },
      { term: 'SLO', expansion: 'Service level objective' },
    ];
    const { system, messages } = buildCompactionMessages(
      { ts: '2026-11-30T00:00:00Z', content: 'Shipped the ECP export' },
      [{ id: 'm1', ts: '2026-11-01T00:00:00Z', content: 'ECP export planned', topics: ['ecp'] }],
      glossary,
    );
    expect(system).toBe(COMPACTION_SYSTEM_PROMPT);
    const user = messages[0].content;
    expect(user).toContain('GLOSSARY (reference supplied by the user: these are the only expansions you may use for these terms');
    expect(user).toContain('<data source="glossary">\nECP = Edge Control Plane\n</data>');
    expect(user).not.toContain('SLO');
    // Context lines come first; the glossary is appended after them.
    expect(user.indexOf('GLOSSARY')).toBeGreaterThan(user.indexOf('[id=m1]'));
  });

  it('leaves the compaction message unchanged when nothing matches', () => {
    const entry = { ts: '2026-11-30T00:00:00Z', content: 'moved to sqlite' };
    const without = buildCompactionMessages(entry, []);
    const withUnmatched = buildCompactionMessages(entry, [], [{ term: 'ECP', expansion: 'x' }]);
    expect(withUnmatched).toEqual(without);
  });
});

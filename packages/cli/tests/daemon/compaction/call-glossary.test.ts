/**
 * think-cli#122 — write-time compaction with a curation glossary. An
 * unreadable glossary must never break compaction: it logs one warning and
 * the call goes ahead without it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockMessagesCreate = vi.fn();

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    messages = { create: mockMessagesCreate };
  }
  return { default: MockAnthropic };
});

vi.mock('../../../src/lib/llm-consent.js', () => ({
  requireLlmConsent: vi.fn(),
  hasLlmConsent: vi.fn(() => true),
  LlmConsentError: class LlmConsentError extends Error {},
}));

import { runCompaction } from '../../../src/daemon/compaction/call.js';
import { _resetCompactionGlossaryCacheForTests } from '../../../src/daemon/compaction/glossary.js';
import { getConfig, saveConfig } from '../../../src/lib/config.js';

const NEW_ENTRY = { ts: '2026-11-30T10:00:00Z', content: 'Shipped the ECP export behind a flag' };
const CANDIDATES = [
  { id: 'mem_1', ts: '2026-11-01T00:00:00Z', content: 'ECP export planned for November', topics: ['ecp'] },
];
const VALID = {
  content: [
    {
      type: 'tool_use',
      id: 'toolu_test',
      name: 'submit_compaction',
      input: { compacted_text: 'ECP export: shipped behind a flag.', supersedes: ['mem_1'], topics: ['ecp'] },
    },
  ],
  stop_reason: 'tool_use',
};

let tmpDir: string;
let saved: Record<string, string | undefined>;
let savedConfig: ReturnType<typeof getConfig>;

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'think-compaction-glossary-'));
  saved = {
    THINK_ANTHROPIC_KEY: process.env.THINK_ANTHROPIC_KEY,
    THINK_CURATION_GLOSSARY: process.env.THINK_CURATION_GLOSSARY,
  };
  process.env.THINK_ANTHROPIC_KEY = 'test-key';
  delete process.env.THINK_CURATION_GLOSSARY;
  savedConfig = getConfig();
  _resetCompactionGlossaryCacheForTests();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  saveConfig(savedConfig);
  _resetCompactionGlossaryCacheForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function sentUserMessage(callIndex = 0): string {
  const args = mockMessagesCreate.mock.calls[callIndex]![0] as { messages: Array<{ content: string }> };
  return args.messages[0]!.content;
}

describe('runCompaction with a curation glossary', () => {
  it('sends matching glossary entries from compaction.glossaryPath', async () => {
    const file = path.join(tmpDir, 'glossary.txt');
    fs.writeFileSync(file, 'ECP = Edge Control Plane\nSLO = Service level objective\n');
    saveConfig({ ...savedConfig, compaction: { ...savedConfig.compaction, glossaryPath: file } });
    mockMessagesCreate.mockResolvedValueOnce(VALID);

    const result = await runCompaction(NEW_ENTRY, CANDIDATES);

    expect(result.status).toBe('ok');
    const user = sentUserMessage();
    expect(user).toContain('<data source="glossary">\nECP = Edge Control Plane\n</data>');
    expect(user).not.toContain('SLO');
  });

  it('falls back to THINK_CURATION_GLOSSARY when the config key is absent', async () => {
    const file = path.join(tmpDir, 'env-glossary.txt');
    fs.writeFileSync(file, 'ECP = Edge Control Plane\n');
    process.env.THINK_CURATION_GLOSSARY = file;
    mockMessagesCreate.mockResolvedValueOnce(VALID);

    await runCompaction(NEW_ENTRY, CANDIDATES);

    expect(sentUserMessage()).toContain('ECP = Edge Control Plane');
  });

  it('continues without the glossary, warning once, when the file is unreadable', async () => {
    process.env.THINK_CURATION_GLOSSARY = path.join(tmpDir, 'missing.txt');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mockMessagesCreate.mockResolvedValue(VALID);

    const first = await runCompaction(NEW_ENTRY, CANDIDATES);
    const second = await runCompaction(NEW_ENTRY, CANDIDATES);

    expect(first.status).toBe('ok');
    expect(second.status).toBe('ok');
    expect(sentUserMessage(0)).not.toContain('GLOSSARY');
    expect(sentUserMessage(1)).not.toContain('GLOSSARY');
    const warnings = stderr.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.includes('THINK_CURATION_GLOSSARY'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('compacting without a glossary');
  });
});

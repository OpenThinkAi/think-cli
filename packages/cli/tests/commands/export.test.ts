/**
 * `think export -o <file>` writes the bundle owner-only (AGT-2897): it holds
 * every exported entry in full plus the machine's peer id, in plaintext.
 * The DB and config are mocked; the file lands in a throwaway temp dir.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, statSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';

vi.mock('../../src/db/queries.js', () => ({
  getEntries: vi.fn(() => [
    { id: 'e1', timestamp: '2026-12-01T00:00:00.000Z', content: 'a memory' },
  ]),
}));
vi.mock('../../src/lib/config.js', () => ({
  getConfig: vi.fn(() => ({ peerId: 'peer-test' })),
}));
vi.mock('../../src/db/client.js', () => ({
  closeDb: vi.fn(),
}));

describe.skipIf(process.platform === 'win32')('think export -o (AGT-2897)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'think-export-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function runExport(out: string): Promise<void> {
    vi.resetModules();
    const { exportCommand } = await import('../../src/commands/export.js');
    await exportCommand.parseAsync(['-o', out], { from: 'user' });
  }

  it('writes a new bundle file with mode 0600', async () => {
    const out = path.join(dir, 'bundle.json');
    await runExport(out);

    expect(statSync(out).mode & 0o777).toBe(0o600);
    const bundle = JSON.parse(readFileSync(out, 'utf-8'));
    expect(bundle.format).toBe('think-sync-bundle');
    expect(bundle.entryCount).toBe(1);
  });

  it('tightens an existing, world-readable file to 0600', async () => {
    const out = path.join(dir, 'existing.json');
    writeFileSync(out, 'old', 'utf-8');
    chmodSync(out, 0o644);

    await runExport(out);

    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(readFileSync(out, 'utf-8')).not.toBe('old');
  });

  it('writes to a device such as /dev/null without trying to chmod it', async () => {
    await expect(runExport('/dev/null')).resolves.not.toThrow();
  });
});

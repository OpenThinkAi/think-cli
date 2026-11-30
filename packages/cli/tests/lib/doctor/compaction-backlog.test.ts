/**
 * think-cli#120 — `think doctor` compaction-backlog check.
 *
 * The counts are injected: this file tests the reporting and the thresholds,
 * `tests/lib/compaction-scan.test.ts` tests the counting.
 */

import { describe, it, expect } from 'vitest';
import {
  checkCompactionBacklog,
  COMPACTION_BACKLOG_CHECK_ID,
  SKIPPED_WARN_THRESHOLD,
  DEFERRED_WARN_THRESHOLD,
  UNCOMPACTED_OWN_WARN_THRESHOLD,
} from '../../../src/lib/doctor/compaction-backlog.js';
import type { CompactionBacklog } from '../../../src/lib/compaction-backlog.js';

const OWN = { author: 'me', peerId: 'peer-me' };

function backlog(cortex: string, partial: Partial<CompactionBacklog> = {}): CompactionBacklog {
  return {
    cortex,
    permanentlySkipped: 0,
    skippedByReason: { 'retries-exhausted': 0, 'content-fault': 0, unrecorded: 0 },
    running: 0,
    deferred: 0,
    queued: 0,
    uncompacted: 0,
    uncompactedOwn: 0,
    ...partial,
  };
}

function run(byCortex: Record<string, Partial<CompactionBacklog> | Error>, compactionEnabled = true) {
  return checkCompactionBacklog({
    cortexes: Object.keys(byCortex),
    own: OWN,
    compactionEnabled,
    read: (cortex) => {
      const value = byCortex[cortex];
      if (value instanceof Error) throw value;
      return backlog(cortex, value);
    },
  });
}

describe('checkCompactionBacklog', () => {
  it('passes with the counts per cortex when nothing is over a threshold', () => {
    const res = run({
      personal: { uncompacted: 12, uncompactedOwn: 12 },
      team: { permanentlySkipped: 3, skippedByReason: { 'retries-exhausted': 2, 'content-fault': 1, unrecorded: 0 }, running: 1 },
    });
    expect(res.id).toBe(COMPACTION_BACKLOG_CHECK_ID);
    expect(res.status).toBe('pass');
    expect(res.fixable).toBe(false);
    expect(res.detail).toContain('personal: 0 permanently skipped, 0 stuck running, 0 deferred, 12 uncompacted (12 yours)');
    // One `running` row can be the live job, so it is not reported as stuck.
    expect(res.detail).toContain('team: 3 permanently skipped (2 retries-exhausted, 1 content-fault, 0 unrecorded), 0 stuck running');
  });

  it('warns at the skipped threshold and points at `think compaction retry`', () => {
    const res = run({
      team: {
        permanentlySkipped: SKIPPED_WARN_THRESHOLD,
        skippedByReason: { 'retries-exhausted': SKIPPED_WARN_THRESHOLD, 'content-fault': 0, unrecorded: 0 },
      },
    });
    expect(res.status).toBe('warn');
    expect(res.fixable).toBe(false);
    expect(res.detail).toContain('think compaction retry --dry-run');
  });

  it('does not warn one below the skipped threshold', () => {
    expect(run({ team: { permanentlySkipped: SKIPPED_WARN_THRESHOLD - 1 } }).status).toBe('pass');
  });

  it('warns when more than one row is running, since only one compaction runs at a time', () => {
    const res = run({ team: { running: 116 } });
    expect(res.status).toBe('warn');
    expect(res.detail).toContain('115 stuck running');
    expect(res.detail).toContain('restart the daemon');
  });

  it('warns on a large deferred count', () => {
    expect(run({ team: { deferred: DEFERRED_WARN_THRESHOLD - 1 } }).status).toBe('pass');
    const res = run({ team: { deferred: DEFERRED_WARN_THRESHOLD } });
    expect(res.status).toBe('warn');
    expect(res.detail).toContain('waiting for the LLM provider');
  });

  it('warns on a large backlog of this machine\'s own entries, but not other authors\'', () => {
    const othersOnly = run({ team: { uncompacted: 14_400, uncompactedOwn: 10 } });
    expect(othersOnly.status).toBe('pass');
    expect(othersOnly.detail).toContain('14400 uncompacted (10 yours)');

    const own = run({ team: { uncompacted: 14_400, uncompactedOwn: UNCOMPACTED_OWN_WARN_THRESHOLD } });
    expect(own.status).toBe('warn');
  });

  it('does not warn about uncompacted entries on a machine with compaction turned off', () => {
    const res = run({ team: { uncompacted: 5000, uncompactedOwn: 5000 } }, false);
    expect(res.status).toBe('pass');
  });

  it('reports a cortex it could not read instead of counting it as zero', () => {
    const res = run({ good: {}, broken: new Error('database is locked') });
    expect(res.status).toBe('warn');
    expect(res.detail).toContain('broken: could not read (database is locked)');
    expect(res.detail).toContain('1 cortex with nothing skipped, stuck, deferred or uncompacted');
  });

  it('passes when there is no cortex index', () => {
    const res = checkCompactionBacklog({ cortexes: [], own: OWN, compactionEnabled: true });
    expect(res.status).toBe('pass');
  });
});

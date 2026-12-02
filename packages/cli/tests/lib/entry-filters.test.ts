/**
 * Filter parsers in lib/entry-filters.ts, used by `think delete`. Moved from
 * the deleted tests/lib/compaction-scan.test.ts (AGT-2854); the compaction
 * retry-reason case went with compaction.
 */

import { describe, it, expect } from 'vitest';

describe('entry filter parsing', () => {
  it('parseDateBound: a bare date covers the whole UTC day', async () => {
    const { parseDateBound } = await import('../../src/lib/entry-filters.js');
    expect(parseDateBound('2026-11-01', 'since')).toBe('2026-11-01T00:00:00.000Z');
    expect(parseDateBound('2026-11-01', 'until')).toBe('2026-11-02T00:00:00.000Z');
    expect(parseDateBound('2026-11-01T12:30:00Z', 'until')).toBe('2026-11-01T12:30:00.000Z');
    expect(parseDateBound(' 2026-11-01T12:30:00+02:00 ', 'since')).toBe('2026-11-01T10:30:00.000Z');
  });

  it('rejects what it cannot parse, naming the flag', async () => {
    const { parseDateBound, parseLimit, EntryFilterError } = await import('../../src/lib/entry-filters.js');
    expect(() => parseDateBound('yesterday', 'since')).toThrow(EntryFilterError);
    expect(() => parseDateBound('yesterday', 'until')).toThrow(/--until/);
    expect(() => parseLimit('0', 100)).toThrow(/1 to 100/);
    expect(() => parseLimit('101', 100)).toThrow(EntryFilterError);
    expect(() => parseLimit('1.5', 100)).toThrow(EntryFilterError);
    expect(() => parseLimit('ten', 100)).toThrow(EntryFilterError);
    expect(parseLimit('100', 100)).toBe(100);
  });
});

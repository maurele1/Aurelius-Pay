import { describe, expect, it } from 'vitest';
import { doualaClock, dueBusinessDate } from './ledger-check.js';

describe('daily ledger check schedule', () => {
  it('uses Douala time (UTC+1, no daylight saving)', () => {
    expect(doualaClock(new Date('2026-11-29T23:30:00Z'))).toEqual({
      date: '2026-11-30',
      time: '00:30',
    });
    expect(doualaClock(new Date('2026-06-30T23:29:00Z'))).toEqual({
      date: '2026-07-01',
      time: '00:29',
    });
  });

  it('covers the day that just ended, from 00:30 only', () => {
    expect(dueBusinessDate(new Date('2026-11-29T23:29:59Z'))).toBeNull();
    expect(dueBusinessDate(new Date('2026-11-29T23:30:00Z'))).toBe('2026-11-29');
    expect(dueBusinessDate(new Date('2026-11-30T12:00:00Z'))).toBe('2026-11-29');
    // Year and month boundaries.
    expect(dueBusinessDate(new Date('2026-12-31T23:45:00Z'))).toBe('2026-12-31');
    expect(dueBusinessDate(new Date('2027-03-01T08:00:00Z'))).toBe('2027-02-28');
  });
});

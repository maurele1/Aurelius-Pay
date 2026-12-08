import { describe, expect, it } from 'vitest';
import { dueBusinessDate, localClock } from './ledger-check.js';

const DOUALA = 'Africa/Douala';

describe('daily ledger check schedule', () => {
  it('uses the accounting time zone (here Douala: UTC+1, no daylight saving)', () => {
    expect(localClock(new Date('2026-11-29T23:30:00Z'), DOUALA)).toEqual({
      date: '2026-11-30',
      time: '00:30',
    });
    expect(localClock(new Date('2026-06-30T23:29:00Z'), DOUALA)).toEqual({
      date: '2026-07-01',
      time: '00:29',
    });
  });

  it('covers the day that just ended, from 00:30 only', () => {
    expect(dueBusinessDate(new Date('2026-11-29T23:29:59Z'), DOUALA)).toBeNull();
    expect(dueBusinessDate(new Date('2026-11-29T23:30:00Z'), DOUALA)).toBe('2026-11-29');
    expect(dueBusinessDate(new Date('2026-11-30T12:00:00Z'), DOUALA)).toBe('2026-11-29');
    // Year and month boundaries.
    expect(dueBusinessDate(new Date('2026-12-31T23:45:00Z'), DOUALA)).toBe('2026-12-31');
    expect(dueBusinessDate(new Date('2027-03-01T08:00:00Z'), DOUALA)).toBe('2027-02-28');
  });

  it('follows another accounting time zone when the settings change (ADR-0026)', () => {
    // 23:30 UTC is already 00:30 the next day in Douala, but only 18:30 in New York.
    expect(dueBusinessDate(new Date('2026-11-29T23:30:00Z'), 'America/New_York')).toBe(
      '2026-11-28',
    );
    expect(dueBusinessDate(new Date('2026-11-30T05:29:00Z'), 'America/New_York')).toBeNull();
  });
});

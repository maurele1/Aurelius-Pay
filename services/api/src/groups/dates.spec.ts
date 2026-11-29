import { describe, expect, it } from 'vitest';
import { addDays, dueDate } from './groups.service.js';

describe('tontine calendar', () => {
  it('weekly rounds are seven days apart', () => {
    expect([0, 1, 2].map((k) => dueDate('2026-12-28', 'WEEKLY', k))).toEqual([
      '2026-12-28',
      '2027-01-04',
      '2027-01-11',
    ]);
  });

  it('monthly rounds keep the day, or the last day of a shorter month', () => {
    expect([0, 1, 2, 3].map((k) => dueDate('2026-11-30', 'MONTHLY', k))).toEqual([
      '2026-11-30',
      '2026-12-30',
      '2027-01-30',
      '2027-02-28',
    ]);
    expect(dueDate('2027-01-31', 'MONTHLY', 1)).toBe('2027-02-28');
    expect(dueDate('2027-12-15', 'MONTHLY', 2)).toBe('2028-02-15');
  });

  it('adds days across months and leap years', () => {
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

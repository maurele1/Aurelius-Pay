import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkPinStrength } from './pin-policy.js';
import { pinLockAfter } from './access.policy.js';

describe('PIN strength', () => {
  it.each([
    ['12345', 'FORMAT'],
    ['1234567', 'FORMAT'],
    ['12a456', 'FORMAT'],
    [' 12345', 'FORMAT'],
    ['000000', 'REPEATED'],
    ['111111', 'REPEATED'],
    ['123456', 'SEQUENCE'],
    ['654321', 'SEQUENCE'],
    ['890123', 'SEQUENCE'],
    ['121212', 'PATTERN'],
    ['123123', 'PATTERN'],
    ['456654', 'PATTERN'],
    ['159753', 'COMMON'],
    ['147258', 'COMMON'],
  ])('rejects %s (%s)', (pin, reason) => {
    expect(checkPinStrength(pin)).toBe(reason);
  });

  it.each(['483920', '730158', '205847', '918273'])('accepts %s', (pin) => {
    expect(checkPinStrength(pin)).toBeNull();
  });

  it('accepts most random 6-digit codes', () => {
    let accepted = 0;
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 999_999 }), (n) => {
        if (checkPinStrength(n.toString().padStart(6, '0')) === null) accepted++;
      }),
      { numRuns: 1000 },
    );
    expect(accepted).toBeGreaterThan(950);
  });
});

describe('PIN lockout schedule (placeholder, DEC-02)', () => {
  it('no delay before the 5th failure, escalating after, blocked at the 10th', () => {
    expect([1, 2, 3, 4].map(pinLockAfter)).toEqual([0, 0, 0, 0]);
    expect([5, 6, 7, 8, 9].map(pinLockAfter)).toEqual([60, 300, 900, 3600, 3600]);
    expect(pinLockAfter(10)).toBe('BLOCKED');
  });
});

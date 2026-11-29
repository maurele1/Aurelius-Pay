/**
 * PIN format rules (spec ch. 6): exactly 6 digits, not trivial, not on the local list of common codes.
 * No rule asks for personal data (e.g. a birth date) just to check the PIN against it.
 */
export const PIN_PATTERN = /^\d{6}$/;

/**
 * Initial local list of very common 6-digit codes, beyond the patterns caught below.
 * PLACEHOLDER: to be reviewed by the security team (logged in docs/decisions).
 */
const COMMON_PINS = new Set([
  '123321',
  '112233',
  '121314',
  '159753',
  '147258',
  '258369',
  '147852',
  '789456',
  '456123',
  '102030',
  '101010',
  '010101',
  '696969',
  '520520',
  '131313',
  '200000',
  '100000',
  '999999',
  '000001',
  '123654',
  '159357',
  '753951',
  '951753',
  '135790',
  '246810',
  '142536',
  '741852',
  '963852',
  '852963',
  '369258',
  '321654',
  '654987',
  '987654',
  '012345',
  '543210',
  '098765',
]);

export type PinRejection = 'FORMAT' | 'REPEATED' | 'SEQUENCE' | 'PATTERN' | 'COMMON';

export function checkPinStrength(pin: string): PinRejection | null {
  if (!PIN_PATTERN.test(pin)) return 'FORMAT';
  const d = [...pin].map(Number);
  if (d.every((x) => x === d[0])) return 'REPEATED';
  const steps = d.slice(1).map((x, i) => (x - d[i]! + 10) % 10);
  if (steps.every((s) => s === 1) || steps.every((s) => s === 9)) return 'SEQUENCE';
  // Repeated blocks: 121212, 123123, 112112
  if (pin.slice(0, 2).repeat(3) === pin || pin.slice(0, 3).repeat(2) === pin) return 'PATTERN';
  // Mirrored halves: 123321, 456654
  if (pin.slice(0, 3) === [...pin.slice(3)].reverse().join('')) return 'PATTERN';
  if (COMMON_PINS.has(pin)) return 'COMMON';
  return null;
}

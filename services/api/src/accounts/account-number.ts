import { randomInt } from 'node:crypto';

/**
 * Public account number (spec ch. 5, DEC-04 proposal):
 *   "AP" + country (2 letters) + 14 cryptographically random digits + 2 check digits.
 * Check digits: letters A..Z -> 10..35, digits kept; check = 98 - (n·100 mod 97), so that the whole
 * converted string is ≡ 1 (mod 97). Internal convention only; it certifies no bank compatibility.
 * The number carries no personal data.
 */
export const ACCOUNT_NUMBER_PATTERN = /^AP[A-Z]{2}\d{16}$/;
const RANDOM_DIGITS = 14;

export function mod97(input: string): number {
  let rem = 0;
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code >= 48 && code <= 57) {
      rem = (rem * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      rem = (rem * 100 + (code - 55)) % 97; // A=10 … Z=35, always two digits
    } else {
      throw new Error('Account number may only contain A-Z and 0-9');
    }
  }
  return rem;
}

export function checkDigits(body: string): string {
  const check = 98 - mod97(`${body}00`);
  return check.toString().padStart(2, '0');
}

export function isValidAccountNumber(value: string): boolean {
  return ACCOUNT_NUMBER_PATTERN.test(value) && mod97(value) === 1;
}

/** `random` is injectable for tests; production uses crypto.randomInt. */
export function generateAccountNumber(
  country: string,
  random: (maxExclusive: number) => number = randomInt,
): string {
  if (!/^[A-Z]{2}$/.test(country)) throw new Error('Country must be two uppercase letters');
  let digits = '';
  for (let i = 0; i < RANDOM_DIGITS; i++) digits += random(10).toString();
  const body = `AP${country}${digits}`;
  return `${body}${checkDigits(body)}`;
}

/** Groups by 4 for display: "APCM 1234 5678 9012 3456". */
export function formatAccountNumber(value: string): string {
  return value.replace(/(.{4})(?=.)/g, '$1 ');
}

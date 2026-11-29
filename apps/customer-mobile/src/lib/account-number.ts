/**
 * Public account number check (spec ch. 5, DEC-04): "AP" + country + 14 digits + 2 check digits,
 * letters A..Z → 10..35, whole string ≡ 1 (mod 97). Same rule as services/api; checking on the
 * phone only catches typing mistakes early. The server still decides (lookup).
 */
export const ACCOUNT_NUMBER_PATTERN = /^AP[A-Z]{2}\d{16}$/;

function mod97(input: string): number {
  let rem = 0;
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code >= 48 && code <= 57) rem = (rem * 10 + (code - 48)) % 97;
    else if (code >= 65 && code <= 90) rem = (rem * 100 + (code - 55)) % 97;
    else return -1;
  }
  return rem;
}

export function normalizeAccountNumber(text: string): string {
  return text.replace(/[\s\u202f\u00a0-]/g, '').toUpperCase();
}

export function isValidAccountNumber(value: string): boolean {
  return ACCOUNT_NUMBER_PATTERN.test(value) && mod97(value) === 1;
}

/** "APCM 1234 5678 9012 3456" for display. */
export function formatAccountNumber(value: string): string {
  return value.replace(/(.{4})(?=.)/g, '$1 ');
}

import fc from 'fast-check';
import { checkDigits } from '../../../../services/api/src/accounts/account-number';
import {
  formatAccountNumber,
  isValidAccountNumber,
  normalizeAccountNumber,
} from '@aurelius/ui/src/account-number';

describe('account number check on the phone', () => {
  it('agrees with the server rule for every generated number (property)', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^\d{14}$/), (digits) => {
        const body = `APCM${digits}`;
        const valid = `${body}${checkDigits(body)}`;
        expect(isValidAccountNumber(valid)).toBe(true);
        // Any single changed digit is caught.
        const i = 4 + (Number(digits[0]) % 14);
        const swapped =
          valid.slice(0, i) + String((Number(valid[i]) + 1) % 10) + valid.slice(i + 1);
        expect(isValidAccountNumber(swapped)).toBe(false);
      }),
    );
  });

  it('normalizes what the customer types and formats for display', () => {
    expect(normalizeAccountNumber(' apcm 1234-5678 ')).toBe('APCM12345678');
    expect(formatAccountNumber('APCM12345678901234')).toBe('APCM 1234 5678 9012 34');
    expect(isValidAccountNumber('APCM1234')).toBe(false);
  });
});

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  checkDigits,
  formatAccountNumber,
  generateAccountNumber,
  isValidAccountNumber,
  mod97,
} from './account-number.js';

const country = fc
  .tuple(fc.integer({ min: 65, max: 90 }), fc.integer({ min: 65, max: 90 }))
  .map(([a, b]) => String.fromCharCode(a, b));
const digits14 = fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 14, maxLength: 14 });

function fromDigits(cc: string, ds: number[]): string {
  let i = 0;
  return generateAccountNumber(cc, () => ds[i++]!);
}

describe('account number (DEC-04)', () => {
  it('every generated number has the AP + CC + 16 digits shape and is ≡ 1 mod 97', () => {
    fc.assert(
      fc.property(country, digits14, (cc, ds) => {
        const n = fromDigits(cc, ds);
        expect(n).toMatch(new RegExp(`^AP${cc}\\d{16}$`));
        expect(mod97(n)).toBe(1);
        expect(isValidAccountNumber(n)).toBe(true);
      }),
    );
  });

  it('detects every single-character substitution', () => {
    fc.assert(
      fc.property(
        country,
        digits14,
        fc.integer({ min: 4, max: 19 }),
        fc.integer({ min: 1, max: 9 }),
        (cc, ds, pos, delta) => {
          const n = fromDigits(cc, ds);
          const d = (Number(n[pos]) + delta) % 10;
          const altered = n.slice(0, pos) + d + n.slice(pos + 1);
          expect(isValidAccountNumber(altered)).toBe(false);
        },
      ),
    );
  });

  it('detects every transposition of two different adjacent digits', () => {
    fc.assert(
      fc.property(country, digits14, fc.integer({ min: 4, max: 18 }), (cc, ds, pos) => {
        const n = fromDigits(cc, ds);
        fc.pre(n[pos] !== n[pos + 1]);
        const swapped = n.slice(0, pos) + n[pos + 1] + n[pos] + n.slice(pos + 2);
        expect(isValidAccountNumber(swapped)).toBe(false);
      }),
    );
  });

  // Like IBAN, mod 97 catches every single-character error; changing two characters at once is
  // caught with probability 96/97 only, so this property is about one letter.
  it('a change of one country letter is detected', () => {
    fc.assert(
      fc.property(
        country,
        digits14,
        fc.integer({ min: 2, max: 3 }),
        fc.integer({ min: 65, max: 90 }),
        (cc, ds, pos, letter) => {
          const n = fromDigits(cc, ds);
          fc.pre(n.charCodeAt(pos) !== letter);
          const altered = n.slice(0, pos) + String.fromCharCode(letter) + n.slice(pos + 1);
          expect(isValidAccountNumber(altered)).toBe(false);
        },
      ),
    );
  });

  it('uses crypto randomness by default and produces distinct numbers', () => {
    const seen = new Set(Array.from({ length: 2000 }, () => generateAccountNumber('CM')));
    expect(seen.size).toBe(2000);
  });

  it('matches a hand-computed example', () => {
    // "APCM00000000000000" -> 10 25 12 22 + 14 zeros + "00"
    expect(checkDigits('APCM00000000000000')).toBe(
      (98 - Number(BigInt('10251222' + '0'.repeat(14) + '00') % 97n)).toString().padStart(2, '0'),
    );
  });

  it('rejects malformed input', () => {
    for (const bad of ['', 'AP', 'APcm1234567890123456', 'XXCM1234567890123456', 'APCM123']) {
      expect(isValidAccountNumber(bad)).toBe(false);
    }
  });

  it('formats in groups of four', () => {
    expect(formatAccountNumber('APCM1234567890123456')).toBe('APCM 1234 5678 9012 3456');
  });
});

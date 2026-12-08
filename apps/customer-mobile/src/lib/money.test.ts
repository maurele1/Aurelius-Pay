import fc from 'fast-check';
import { formatMinor, parseAmountInput } from '@aurelius/ui/src/money';

const NNBSP = ' ';

describe('money', () => {
  it('formats XAF minor units with French grouping, no decimals', () => {
    expect(formatMinor('10000', 'XAF')).toBe(`10${NNBSP}000 FCFA`);
    expect(formatMinor('0', 'XAF')).toBe('0 FCFA');
    expect(formatMinor('1234567', 'XAF', 'en')).toBe(`1${NNBSP}234${NNBSP}567 FCFA`);
    expect(formatMinor('-500', 'XAF')).toBe('-500 FCFA');
    // Another currency of the ledger keeps its ISO decimals, without a float (ADR-0026).
    expect(formatMinor('123456', 'EUR', 'en')).toBe(`1${NNBSP}234.56 EUR`);
    expect(parseAmountInput('12,5', 'EUR')).toBe('1250');
    expect(() => formatMinor('1', 'ABC')).toThrow();
    expect(formatMinor('9223372036854775807', 'XAF')).toContain('9');
  });

  it('refuses anything that is not an integer string', () => {
    for (const bad of ['1.5', '1e3', '', 'abc', '10 000'])
      expect(() => formatMinor(bad, 'XAF')).toThrow();
    expect(() => formatMinor('1', 'ABC')).toThrow(); // a currency without known decimals
  });

  it('parses what the customer types: positive integers only for XAF', () => {
    expect(parseAmountInput('10 000', 'XAF')).toBe('10000');
    expect(parseAmountInput(`10${NNBSP}000`, 'XAF')).toBe('10000');
    expect(parseAmountInput('0', 'XAF')).toBeNull();
    expect(parseAmountInput('-5', 'XAF')).toBeNull();
    expect(parseAmountInput('12,5', 'XAF')).toBeNull();
    expect(parseAmountInput('1e3', 'XAF')).toBeNull();
    expect(parseAmountInput('99999999999999999999', 'XAF')).toBeNull();
  });

  it('round-trips every amount exactly (property)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 9_223_372_036_854_775_807n }), (n) => {
        const shown = formatMinor(n.toString(), 'XAF').replace(' FCFA', '');
        expect(parseAmountInput(shown, 'XAF')).toBe(n.toString());
      }),
    );
  });
});

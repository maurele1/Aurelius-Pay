import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { applyRate, computeFee, computeTax, type FeeRule, price, type TaxRule } from './pricing.js';

const feeRule = (over: Partial<FeeRule> = {}): FeeRule => ({
  id: 'fee',
  ruleCode: 'FEE',
  version: 1,
  fixedMinor: 0n,
  rateBp: 100,
  floorMinor: 50n,
  capMinor: 5000n,
  rounding: 'DOWN',
  placeholder: true,
  ...over,
});

const taxRule = (over: Partial<TaxRule> = {}): TaxRule => ({
  id: 'tax',
  taxCode: 'TAX',
  version: 1,
  collector: 'C',
  base: 'FEE',
  fixedMinor: 0n,
  rateBp: 1000,
  thresholdMinor: 0n,
  capMinor: null,
  rounding: 'DOWN',
  placeholder: true,
  ...over,
});

const amount = fc.bigInt({ min: 1n, max: 10n ** 15n });
const rate = fc.integer({ min: 0, max: 10_000 });
const rounding = fc.constantFrom('DOWN' as const, 'UP' as const, 'HALF_UP' as const);

describe('applyRate', () => {
  it('rounds as documented', () => {
    expect(applyRate(149n, 100, 'DOWN')).toBe(1n); // 1.49
    expect(applyRate(149n, 100, 'UP')).toBe(2n);
    expect(applyRate(149n, 100, 'HALF_UP')).toBe(1n);
    expect(applyRate(150n, 100, 'HALF_UP')).toBe(2n); // 1.50
    expect(applyRate(200n, 100, 'UP')).toBe(2n); // exact: no rounding
  });

  it('stays within one minor unit of the exact value, in the documented direction', () => {
    fc.assert(
      fc.property(amount, rate, rounding, (a, r, mode) => {
        const v = applyRate(a, r, mode);
        const exactTimes = a * BigInt(r); // exact value × 10 000
        expect(v * 10_000n <= exactTimes + 10_000n).toBe(true);
        expect(v * 10_000n >= exactTimes - 10_000n).toBe(true);
        if (mode === 'DOWN') expect(v * 10_000n <= exactTimes).toBe(true);
        if (mode === 'UP') expect(v * 10_000n >= exactTimes).toBe(true);
      }),
    );
  });

  it('rejects invalid input instead of guessing', () => {
    expect(() => applyRate(-1n, 100, 'DOWN')).toThrow();
    expect(() => applyRate(1n, 10_001, 'DOWN')).toThrow();
    expect(() => applyRate(1n, 1.5, 'DOWN')).toThrow();
  });
});

describe('fees and taxes', () => {
  it('applies floor and cap', () => {
    expect(computeFee(feeRule(), 1_000n)).toBe(50n); // 10 → floor 50
    expect(computeFee(feeRule(), 10_000n)).toBe(100n);
    expect(computeFee(feeRule(), 10_000_000n)).toBe(5_000n); // 100 000 → cap
  });

  it('applies a tax only from its threshold, with its cap', () => {
    const t = taxRule({ base: 'PRINCIPAL', rateBp: 50, thresholdMinor: 1_000n, capMinor: 20n });
    expect(computeTax(t, 999n)).toBe(0n);
    expect(computeTax(t, 2_000n)).toBe(10n);
    expect(computeTax(t, 1_000_000n)).toBe(20n);
  });

  it('total = principal + fee + taxes, recipient gets the principal, all non-negative integers', () => {
    fc.assert(
      fc.property(amount, rate, rate, rounding, rounding, (a, fr, tr, fm, tm) => {
        const taxes = [
          taxRule({ rateBp: tr, rounding: tm }),
          taxRule({ id: 't2', taxCode: 'ATAX', base: 'PRINCIPAL', rateBp: tr, rounding: tm }),
        ];
        const b = price(a, feeRule({ rateBp: fr, rounding: fm, capMinor: null }), taxes);
        expect(b.totalDebitMinor).toBe(b.principalMinor + b.feeMinor + b.taxTotalMinor);
        expect(b.taxTotalMinor).toBe(b.taxes.reduce((s, t) => s + t.amountMinor, 0n));
        expect(b.recipientCreditMinor).toBe(a);
        expect(b.feeMinor >= 0n && b.taxTotalMinor >= 0n).toBe(true);
        // Stable order whatever the input order.
        expect(b.taxes.map((t) => t.taxCode)).toEqual(['ATAX', 'TAX']);
      }),
    );
  });

  it('keeps each tax on its own base', () => {
    const b = price(10_000n, feeRule(), [
      taxRule({ id: 'a', taxCode: 'ON_FEE', base: 'FEE', rateBp: 1000 }),
      taxRule({ id: 'b', taxCode: 'ON_PRINCIPAL', base: 'PRINCIPAL', rateBp: 25 }),
    ]);
    expect(b.feeMinor).toBe(100n);
    expect(b.taxes.map((t) => [t.taxCode, t.amountMinor])).toEqual([
      ['ON_FEE', 10n],
      ['ON_PRINCIPAL', 25n],
    ]);
    expect(b.totalDebitMinor).toBe(10_135n);
  });

  it('refuses a non-positive principal', () => {
    expect(() => price(0n, feeRule(), [])).toThrow();
  });
});

/**
 * Fee and tax arithmetic (spec ch. 13). Pure functions over bigint minor units: no floating point,
 * one documented rounding per rule, and every component kept separate.
 */
export type Rounding = 'DOWN' | 'UP' | 'HALF_UP';

export interface FeeRule {
  id: string;
  ruleCode: string;
  version: number;
  fixedMinor: bigint;
  rateBp: number;
  floorMinor: bigint;
  capMinor: bigint | null;
  rounding: Rounding;
  placeholder: boolean;
}

export interface TaxRule {
  id: string;
  taxCode: string;
  version: number;
  collector: string;
  base: 'PRINCIPAL' | 'FEE';
  fixedMinor: bigint;
  rateBp: number;
  thresholdMinor: bigint;
  capMinor: bigint | null;
  rounding: Rounding;
  placeholder: boolean;
}

export interface TaxLine {
  taxRuleId: string;
  taxCode: string;
  version: number;
  collector: string;
  base: 'PRINCIPAL' | 'FEE';
  amountMinor: bigint;
}

export interface PriceBreakdown {
  principalMinor: bigint;
  feeMinor: bigint;
  taxes: TaxLine[];
  taxTotalMinor: bigint;
  totalDebitMinor: bigint;
  recipientCreditMinor: bigint;
}

const BP = 10_000n;

/** amount × rateBp / 10 000, rounded as the rule says. amount ≥ 0, 0 ≤ rateBp ≤ 10 000. */
export function applyRate(amount: bigint, rateBp: number, rounding: Rounding): bigint {
  if (amount < 0n || !Number.isInteger(rateBp) || rateBp < 0 || rateBp > 10_000) {
    throw new RangeError('Invalid rate computation input');
  }
  const numerator = amount * BigInt(rateBp);
  const quotient = numerator / BP;
  const remainder = numerator % BP;
  if (remainder === 0n) return quotient;
  switch (rounding) {
    case 'DOWN':
      return quotient;
    case 'UP':
      return quotient + 1n;
    case 'HALF_UP':
      return remainder * 2n >= BP ? quotient + 1n : quotient;
  }
}

export function computeFee(rule: FeeRule, principal: bigint): bigint {
  let fee = rule.fixedMinor + applyRate(principal, rule.rateBp, rule.rounding);
  if (fee < rule.floorMinor) fee = rule.floorMinor;
  if (rule.capMinor !== null && fee > rule.capMinor) fee = rule.capMinor;
  return fee;
}

export function computeTax(rule: TaxRule, base: bigint): bigint {
  if (base < rule.thresholdMinor) return 0n;
  let tax = rule.fixedMinor + applyRate(base, rule.rateBp, rule.rounding);
  if (rule.capMinor !== null && tax > rule.capMinor) tax = rule.capMinor;
  return tax;
}

/** Full breakdown of an operation; taxes in a stable order (tax code, then version). */
export function price(principal: bigint, fee: FeeRule, taxes: readonly TaxRule[]): PriceBreakdown {
  if (principal <= 0n) throw new RangeError('Principal must be positive');
  const feeMinor = computeFee(fee, principal);
  const lines = [...taxes]
    .sort((a, b) => a.taxCode.localeCompare(b.taxCode) || a.version - b.version)
    .map((t) => ({
      taxRuleId: t.id,
      taxCode: t.taxCode,
      version: t.version,
      collector: t.collector,
      base: t.base,
      amountMinor: computeTax(t, t.base === 'FEE' ? feeMinor : principal),
    }));
  const taxTotalMinor = lines.reduce((sum, l) => sum + l.amountMinor, 0n);
  return {
    principalMinor: principal,
    feeMinor,
    taxes: lines,
    taxTotalMinor,
    totalDebitMinor: principal + feeMinor + taxTotalMinor,
    recipientCreditMinor: principal,
  };
}

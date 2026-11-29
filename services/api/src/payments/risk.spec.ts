import { describe, expect, it } from 'vitest';
import { evaluateRisk, type RiskSignals } from './risk.js';

const base: RiskSignals = {
  totalDebitMinor: 10_000n,
  availableMinor: 1_000_000n,
  payerActive: true,
  firstPaymentToPayee: false,
  recentSecurityChange: false,
  debits1hMinor: 0n,
  debits24hMinor: 0n,
  recentPasskeyLogin: false,
};

describe('risk rules (placeholder thresholds)', () => {
  it('allows an ordinary payment', () => {
    expect(evaluateRisk(base).outcome).toBe('ALLOW');
  });

  it('denies when the payer account is not active', () => {
    expect(evaluateRisk({ ...base, payerActive: false }).outcome).toBe('DENY');
  });

  it('asks for a fresh passkey when the account is almost emptied, not for small accounts', () => {
    expect(
      evaluateRisk({ ...base, totalDebitMinor: 95_000n, availableMinor: 100_000n }).outcome,
    ).toBe('STEP_UP');
    // Small account, small amount: no step-up just because it is most of the balance.
    expect(
      evaluateRisk({ ...base, totalDebitMinor: 9_500n, availableMinor: 10_000n }).outcome,
    ).toBe('ALLOW');
  });

  it('a recent passkey login satisfies the step-up', () => {
    const d = evaluateRisk({
      ...base,
      totalDebitMinor: 95_000n,
      availableMinor: 100_000n,
      recentPasskeyLogin: true,
    });
    expect(d.outcome).toBe('ALLOW');
    expect(d.reasons).toContain('STEP_UP_SATISFIED');
  });

  it('first large payment to a new beneficiary needs a step-up', () => {
    expect(
      evaluateRisk({ ...base, firstPaymentToPayee: true, totalDebitMinor: 100_000n }).outcome,
    ).toBe('STEP_UP');
    expect(evaluateRisk({ ...base, firstPaymentToPayee: true }).outcome).toBe('ALLOW');
  });

  it('reviews large debits right after a security change, and cumulative velocity', () => {
    expect(
      evaluateRisk({ ...base, recentSecurityChange: true, totalDebitMinor: 50_000n }).outcome,
    ).toBe('REVIEW');
    expect(evaluateRisk({ ...base, debits1hMinor: 295_000n }).outcome).toBe('REVIEW');
    expect(evaluateRisk({ ...base, debits24hMinor: 745_000n }).outcome).toBe('REVIEW');
    // Review wins over step-up, and a recent login does not lift a review.
    const d = evaluateRisk({
      ...base,
      recentSecurityChange: true,
      totalDebitMinor: 95_000n,
      availableMinor: 100_000n,
      recentPasskeyLogin: true,
    });
    expect(d.outcome).toBe('REVIEW');
  });
});

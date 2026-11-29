import { describe, expect, it } from 'vitest';
import { quoteHash, type QuoteHashInput } from './quote-hash.js';

const q: QuoteHashInput = {
  quoteId: '00000000-0000-4000-8000-000000000001',
  operationType: 'INTERNAL_TRANSFER',
  payerAccountId: '00000000-0000-4000-8000-000000000002',
  payeeAccountId: '00000000-0000-4000-8000-000000000003',
  currency: 'XAF',
  principalMinor: 10_000n,
  feeMinor: 100n,
  feeRuleId: '00000000-0000-4000-8000-000000000004',
  taxes: [
    {
      taxRuleId: '00000000-0000-4000-8000-000000000005',
      taxCode: 'T',
      version: 1,
      amountMinor: 10n,
    },
  ],
  totalDebitMinor: 10_110n,
  recipientCreditMinor: 10_000n,
  expiresAt: new Date('2026-11-29T10:00:00.000Z'),
};

describe('quote hash', () => {
  it('is stable for the same content', () => {
    expect(quoteHash(q)).toBe(quoteHash({ ...q }));
    expect(quoteHash(q)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with any element the payer agrees to', () => {
    const variants: Array<Partial<QuoteHashInput>> = [
      { payeeAccountId: '00000000-0000-4000-8000-000000000009' },
      { principalMinor: 10_001n },
      { feeMinor: 101n },
      { currency: 'XTS' },
      { feeRuleId: '00000000-0000-4000-8000-000000000008' },
      { taxes: [{ ...q.taxes[0]!, version: 2 }] },
      { taxes: [{ ...q.taxes[0]!, amountMinor: 11n }] },
      { expiresAt: new Date('2026-11-29T10:00:00.001Z') },
    ];
    for (const v of variants) expect(quoteHash({ ...q, ...v })).not.toBe(quoteHash(q));
  });
});

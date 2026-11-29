import { describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from './harness.js';
import { balanceOf, fund, pay } from './payments-harness.js';

const { ctx, http } = useApi();

describe('internal transfer, end to end', () => {
  it('debits total, credits principal, records fee and tax, all in one ledger transaction', async () => {
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 100_000n);

    const { quote, orderId, res } = await pay(http, payer, payee, '10000');
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('COMPLETED');
    // Fictional placeholder pricing: 1 % fee (floor 50), 10 % tax on the fee, rounded down.
    expect(quote).toMatchObject({
      principal_minor: '10000',
      fee_minor: '100',
      tax_total_minor: '10',
      total_debit_minor: '10110',
      simulation: true,
    });
    expect((await balanceOf(http, payer)).available).toBe(100_000n - 10_110n);
    expect((await balanceOf(http, payee)).available).toBe(10_000n);

    const lines = await ctx.owner.query<{ family: string; side: string; amount_minor: string }>(
      `SELECT a.family, e.side, e.amount_minor FROM ledger.journal_entries e
         JOIN ledger.journal_transactions t ON t.id = e.transaction_id
         JOIN ledger.ledger_accounts a ON a.id = e.account_id
        WHERE t.reference = $1 ORDER BY e.line_no`,
      [`payment:${orderId}`],
    );
    expect(lines.rows).toEqual([
      { family: 'CUSTOMER_LIABILITY', side: 'DEBIT', amount_minor: '10110' },
      { family: 'CUSTOMER_LIABILITY', side: 'CREDIT', amount_minor: '10000' },
      { family: 'FEE_REVENUE', side: 'CREDIT', amount_minor: '100' },
      { family: 'TAX_PAYABLE', side: 'CREDIT', amount_minor: '10' },
    ]);

    const receipt = await http()
      .get(`/v1/payment-orders/${orderId}/receipt`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(receipt.body).toMatchObject({ receipt_type: 'FINAL', total_debit_minor: '10110' });
  });
});

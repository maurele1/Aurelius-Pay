import { describe, expect, it } from 'vitest';
import { grant, linkBusiness } from '../../e2e/src/business-harness.js';
import { signUpActive, useApi } from '../../e2e/src/harness.js';
import { balanceOf } from '../../e2e/src/payments-harness.js';
import {
  authorizeRefund,
  orgBalance,
  paidShop,
  prepareRefund,
  refundProofs,
} from '../../e2e/src/refunds-harness.js';

/** Phase 5 part 3 (ADR-0007): refunds under concurrency, and what the database refuses. */
const { ctx, http } = useApi();

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

describe('refunds under concurrency', () => {
  it('concurrent partial refunds never go beyond the payment (TC-B08)', async () => {
    const { shopOwner, org, customer, orderId } = await paidShop(http, ctx.owner, '10000');
    const before = (await balanceOf(http, customer)).available;
    const orgBefore = await orgBalance(http, shopOwner, org.organization_id);
    // Three refunds of 4 000 prepared and proven one by one, then approved at the same moment.
    shopOwner.businessAuthenticator.reportsZeroCounter = true;
    const prepared = [];
    for (let i = 0; i < 3; i++) {
      const refundId = await prepareRefund(http, shopOwner, orderId, '4000');
      prepared.push({ refundId, body: await refundProofs(http, shopOwner, refundId) });
    }
    const results = await Promise.all(
      prepared.map((p) => authorizeRefund(http, shopOwner, p.refundId, p.body)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 400]);
    const refused = results.find((r) => r.status === 400)!;
    expect(refused.body.error.details).toMatchObject({ refundable_minor: '2000' });

    const rows = await ctx.owner.query<{ status: string; status_reason: string | null }>(
      'SELECT status, status_reason FROM app.refund_orders WHERE original_order_id = $1 ORDER BY status',
      [orderId],
    );
    expect(rows.rows).toEqual([
      { status: 'COMPLETED', status_reason: null },
      { status: 'COMPLETED', status_reason: null },
      { status: 'FAILED', status_reason: 'REFUND_EXCEEDS_REFUNDABLE' },
    ]);
    expect((await balanceOf(http, customer)).available).toBe(before + 8000n);
    expect(await orgBalance(http, shopOwner, org.organization_id)).toBe(orgBefore - 8000n);
    await verifyLedger();
  });

  it('a refund posts the principal only: the original fee and tax stay collected (TC-E05)', async () => {
    const { shopOwner, orderId } = await paidShop(http, ctx.owner, '10000');
    const refundId = await prepareRefund(http, shopOwner, orderId, '10000');
    const done = await authorizeRefund(
      http,
      shopOwner,
      refundId,
      await refundProofs(http, shopOwner, refundId),
    );
    expect(done.status).toBe(201);
    const lines = await ctx.owner.query<{ family: string; side: string; amount_minor: string }>(
      `SELECT a.family, l.side, l.amount_minor::text
         FROM ledger.journal_transactions t
         JOIN ledger.journal_entries l ON l.transaction_id = t.id
         JOIN ledger.ledger_accounts a ON a.id = l.account_id
        WHERE t.reference = $1 ORDER BY l.side`,
      [`refund:${refundId}`],
    );
    expect(lines.rows).toEqual([
      { family: 'BUSINESS_LIABILITY', side: 'DEBIT', amount_minor: '10000' },
      { family: 'CUSTOMER_LIABILITY', side: 'CREDIT', amount_minor: '10000' },
    ]);
    // The original posting keeps its fee and tax lines.
    const original = await ctx.owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ledger.journal_entries l
         JOIN ledger.journal_transactions t ON t.id = l.transaction_id
        WHERE t.reference = $1 AND (l.business_ref = 'FEE' OR l.business_ref LIKE 'TAX:%')`,
      [`payment:${orderId}`],
    );
    expect(original.rows[0]!.n).toBe(2);
    await verifyLedger();
  });
});

describe('the database guards refunds', () => {
  it('refuses a self-approved large refund, changed amounts, another account and too much refunded', async () => {
    const { shopOwner, org, orderId } = await paidShop(http, ctx.owner, '150000');
    const manager = await linkBusiness(http, await signUpActive(http));
    await grant(http, shopOwner, org.organization_id, manager, 'MANAGER');
    const refundId = await prepareRefund(http, shopOwner, orderId, '120000');

    const app = await ctx.owner.connect();
    try {
      await app.query('SET ROLE aurelius_app');
      // Two-person rule: the preparer of a refund above the threshold never approves it.
      await expect(
        app.query('UPDATE app.refund_orders SET approved_by = prepared_by WHERE id = $1', [
          refundId,
        ]),
      ).rejects.toThrow(/refund_orders_check/);
      await expect(
        app.query('UPDATE app.refund_orders SET principal_minor = 1 WHERE id = $1', [refundId]),
      ).rejects.toThrow(/ORDER_IMMUTABLE/);
      await expect(
        app.query('UPDATE app.refund_quotes SET principal_minor = 1 WHERE original_order_id = $1', [
          orderId,
        ]),
      ).rejects.toThrow(/permission denied/);
      // A refund to any account other than the original payer's is refused.
      await expect(
        app.query(
          `INSERT INTO app.refund_quotes (organization_id, prepared_by, original_order_id,
             payer_account_id, payee_account_id, currency, principal_minor, fee_minor,
             tax_total_minor, total_debit_minor, recipient_credit_minor, fee_rule_id, taxes,
             placeholder_pricing, requires_second_approver, reason, quote_hash, expires_at)
           SELECT q.organization_id, q.prepared_by, q.original_order_id, q.payer_account_id,
                  pa.id, q.currency, 1, 0, 0, 1, 1, q.fee_rule_id, q.taxes, true, false,
                  'Autre compte', repeat('a', 64), now() + interval '1 minute'
             FROM app.refund_quotes q, app.payment_accounts pa
            WHERE q.original_order_id = $1 AND pa.id NOT IN (q.payer_account_id, q.payee_account_id)
            LIMIT 1`,
          [orderId],
        ),
      ).rejects.toThrow(/REFUND_MISMATCH/);
      await expect(app.query('DELETE FROM app.refund_orders')).rejects.toThrow(/permission denied/);
    } finally {
      await app.query('RESET ROLE');
      app.release();
    }

    // The manager approves 120 000, the owner 30 000: the payment is fully refunded.
    expect(
      (await authorizeRefund(http, manager, refundId, await refundProofs(http, manager, refundId)))
        .status,
    ).toBe(201);
    const second = await prepareRefund(http, manager, orderId, '30000');
    const third = await prepareRefund(http, manager, orderId, '30000');
    expect(
      (await authorizeRefund(http, shopOwner, second, await refundProofs(http, shopOwner, second)))
        .status,
    ).toBe(201);
    const ownerId = await ctx.owner.query<{ user_id: string }>(
      `SELECT user_id FROM app.organization_memberships
        WHERE organization_id = $1 AND role = 'OWNER' AND revoked_at IS NULL`,
      [org.organization_id],
    );
    // Even the schema owner cannot change a quote, nor complete one more refund of this payment.
    await expect(
      ctx.owner.query(
        'UPDATE app.refund_quotes SET principal_minor = 1 WHERE original_order_id = $1',
        [orderId],
      ),
    ).rejects.toThrow(/APPEND_ONLY/);
    await expect(
      ctx.owner.query(
        `UPDATE app.refund_orders SET status = 'COMPLETED', approved_by = $2, completed_at = now(),
                journal_transaction_id = (SELECT journal_transaction_id FROM app.payment_orders WHERE id = $3)
          WHERE id = $1`,
        [third, ownerId.rows[0]!.user_id, orderId],
      ),
    ).rejects.toThrow(/REFUND_EXCEEDS_REFUNDABLE/);
    await verifyLedger();
  });
});

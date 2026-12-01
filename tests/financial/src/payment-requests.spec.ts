import { describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from '../../e2e/src/harness.js';
import { quoteFor } from '../../e2e/src/invoices-harness.js';
import { authorize, fund, idem, order, proofs } from '../../e2e/src/payments-harness.js';

/**
 * Payment requests in the database (ADR-0019): immutable, never deleted, closed only once, and
 * paid at most once whatever the application does.
 */
const { ctx, http } = useApi();

async function paidRequest() {
  const creator = await signUpActive(http);
  const payer = await signUpActive(http);
  await fund(ctx.owner, payer.accountId!, 10_000n);
  const created = await http()
    .post('/v1/payment-requests')
    .set(bearer(creator.accessToken))
    .set(idem())
    .send({ payer_account_number: payer.accountNumber, amount_minor: '500', currency: 'XAF' })
    .expect(201);
  const id = created.body.request_id as string;
  const found = await http()
    .post('/v1/beneficiary-lookups')
    .set(bearer(payer.accessToken))
    .send({ payment_request_id: id })
    .expect(201);
  const q = await quoteFor(http, payer, found.body.beneficiary_lookup_id as string, '500');
  const orderId = await order(http, payer, q.body.quote_id as string);
  const res = await authorize(http, payer, orderId, await proofs(http, payer, orderId));
  expect(res.status).toBe(201);
  return { id, orderId, payer, creator };
}

describe('payment requests in the database', () => {
  it('never changes the amount or the parties, never deletes, never reopens a paid request', async () => {
    const { id } = await paidRequest();
    await expect(
      ctx.owner.query('UPDATE app.payment_requests SET amount_minor = 1 WHERE id = $1', [id]),
    ).rejects.toThrow(/immutable/);
    await expect(
      ctx.owner.query('DELETE FROM app.payment_requests WHERE id = $1', [id]),
    ).rejects.toThrow(/never deleted/);
    await expect(
      ctx.owner.query(
        "UPDATE app.payment_requests SET status = 'DECLINED', paid_order_id = NULL WHERE id = $1",
        [id],
      ),
    ).rejects.toThrow(/INVALID_STATUS_TRANSITION/);
  });

  it('refuses a second completed order for the same request', async () => {
    const { id, orderId } = await paidRequest();
    const { rows } = await ctx.owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.payment_orders
        WHERE payment_request_id = $1 AND status = 'COMPLETED'`,
      [id],
    );
    expect(rows[0]!.n).toBe(1);
    const req = await ctx.owner.query(
      'SELECT status, paid_order_id FROM app.payment_requests WHERE id = $1',
      [id],
    );
    expect(req.rows[0]).toEqual({ status: 'PAID', paid_order_id: orderId });
    // The unique index is the last line of defence.
    const idx = await ctx.owner.query(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'payment_orders_request_paid_once_idx'",
    );
    expect(idx.rows[0].indexdef).toMatch(/UNIQUE INDEX .*\(payment_request_id\) WHERE/);
  });

  it('refuses an order for a request from anyone but its targeted payer', async () => {
    const creator = await signUpActive(http);
    const payer = await signUpActive(http);
    const other = await signUpActive(http);
    await fund(ctx.owner, other.accountId!, 10_000n);
    const created = await http()
      .post('/v1/payment-requests')
      .set(bearer(creator.accessToken))
      .set(idem())
      .send({ payer_account_number: payer.accountNumber, amount_minor: '500', currency: 'XAF' })
      .expect(201);
    // A plain quote of the other user, copied with the request id: the database refuses it.
    const lookup = await http()
      .post('/v1/beneficiary-lookups')
      .set(bearer(other.accessToken))
      .send({ account_number: creator.accountNumber })
      .expect(201);
    const q = await quoteFor(http, other, lookup.body.beneficiary_lookup_id as string, '500');
    await expect(
      ctx.owner.query(
        `INSERT INTO app.payment_orders (user_id, quote_id, operation_type, payer_account_id,
           payee_account_id, currency, principal_minor, fee_minor, tax_total_minor,
           total_debit_minor, status, payment_request_id)
         SELECT user_id, id, operation_type, payer_account_id, payee_account_id, currency,
                principal_minor, fee_minor, tax_total_minor, total_debit_minor,
                'AWAITING_AUTHORIZATION', $2
           FROM app.payment_quotes WHERE id = $1`,
        [q.body.quote_id, created.body.request_id],
      ),
    ).rejects.toThrow(/REQUEST_INVALID/);
  });
});

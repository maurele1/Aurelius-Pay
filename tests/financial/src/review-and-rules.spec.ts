import { describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from '../../e2e/src/harness.js';
import {
  authorize,
  balanceOf,
  fund,
  idem,
  order,
  proofs,
  quote,
} from '../../e2e/src/payments-harness.js';

/**
 * Phase 3 review fixes (ADR-0004): reviews that expire release their funds, lookups cannot exceed
 * their cap under concurrency, and the database refuses overlapping pricing rules.
 */
const { ctx, http } = useApi();

async function verifyProjection() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

/** A payment that risk sends to review: large amount right after a new device was added. */
async function orderInReview() {
  const payer = await signUpActive(http);
  const payee = await signUpActive(http);
  await fund(ctx.owner, payer.accountId!, 200_000n);
  await ctx.owner.query(
    `INSERT INTO app.device_credentials (user_id, credential_id, public_key)
     SELECT user_id, 'second-device-' || gen_random_uuid(), '\\x00' FROM app.payment_accounts WHERE id = $1`,
    [payer.accountId],
  );
  const q = await quote(http, payer, payee, '60000');
  const orderId = await order(http, payer, q.quote_id);
  await authorize(http, payer, orderId, await proofs(http, payer, orderId)).expect(202);
  expect((await balanceOf(http, payer)).held).toBe(BigInt(q.total_debit_minor));
  return { payer, payee, orderId };
}

async function passHoldDeadline(orderId: string) {
  await ctx.owner.query(
    `UPDATE ledger.funds_holds SET expires_at = now() - interval '1 second'
      WHERE id = (SELECT hold_id FROM app.payment_orders WHERE id = $1)`,
    [orderId],
  );
}

describe('reviews that are not decided in time', () => {
  it('release the held funds and end the order as EXPIRED (REVIEW_TIMEOUT), once', async () => {
    const { payer, payee, orderId } = await orderInReview();
    await passHoldDeadline(orderId);

    // The worker's sweep (all users) and the API's read (one user) may both run: one effect only.
    const [swept] = (await ctx.owner.query('SELECT app.expire_review_orders(NULL) AS n')).rows;
    expect(swept.n).toBeGreaterThanOrEqual(1);
    const o = await http()
      .get(`/v1/payment-orders/${orderId}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(o.body).toMatchObject({ status: 'EXPIRED', status_reason: 'REVIEW_TIMEOUT' });

    const balance = await balanceOf(http, payer);
    expect(balance).toEqual({ posted: 200_000n, held: 0n, available: 200_000n });
    expect((await balanceOf(http, payee)).posted).toBe(0n);
    const events = await ctx.owner.query(
      `SELECT event FROM app.payment_order_events WHERE order_id = $1 AND event = 'REVIEW_TIMEOUT'`,
      [orderId],
    );
    expect(events.rows).toHaveLength(1);
    const outbox = await ctx.owner.query(
      `SELECT payload FROM app.outbox_events WHERE topic = 'payment.review_expired' AND aggregate_id = $1`,
      [orderId],
    );
    expect(outbox.rows).toEqual([{ payload: { order_id: orderId, user_id: expect.any(String) } }]);
    await verifyProjection();

    // An expired order cannot be cancelled or paid any more.
    await http()
      .post(`/v1/payment-orders/${orderId}/cancel`)
      .set(bearer(payer.accessToken))
      .set(idem())
      .expect(409);
  });

  it('concurrent sweeps and reads expire each order exactly once', async () => {
    const { payer, orderId } = await orderInReview();
    await passHoldDeadline(orderId);
    await Promise.all([
      ...Array.from({ length: 4 }, () => ctx.owner.query('SELECT app.expire_review_orders(NULL)')),
      ...Array.from({ length: 4 }, () =>
        http().get(`/v1/payment-orders/${orderId}`).set(bearer(payer.accessToken)),
      ),
    ]);
    const events = await ctx.owner.query(
      `SELECT count(*)::int AS n FROM app.payment_order_events WHERE order_id = $1 AND event = 'REVIEW_TIMEOUT'`,
      [orderId],
    );
    expect(events.rows[0].n).toBe(1);
    expect((await balanceOf(http, payer)).held).toBe(0n);
    await verifyProjection();
  });

  it('a hold already closed by ledger.expire_holds still ends the order cleanly', async () => {
    const { payer, orderId } = await orderInReview();
    await passHoldDeadline(orderId);
    await ctx.owner.query('SELECT ledger.expire_holds()');
    const o = await http()
      .get(`/v1/payment-orders/${orderId}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(o.body.status).toBe('EXPIRED');
    expect((await balanceOf(http, payer)).held).toBe(0n);
    await verifyProjection();
  });

  it('a review still within its deadline is left alone', async () => {
    const { payer, orderId } = await orderInReview();
    await ctx.owner.query('SELECT app.expire_review_orders(NULL)');
    const o = await http()
      .get(`/v1/payment-orders/${orderId}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(o.body.status).toBe('AWAITING_REVIEW');
  });
});

describe('beneficiary lookup cap under concurrency', () => {
  it('never lets more than 30 lookups per hour through, even all at once', async () => {
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    await ctx.owner.query(
      `INSERT INTO app.beneficiary_lookups (requester_user_id, expires_at)
       SELECT user_id, now() FROM app.payment_accounts, generate_series(1, 25) WHERE id = $1`,
      [payer.accountId],
    );
    const results = await Promise.all(
      Array.from({ length: 15 }, () =>
        http()
          .post('/v1/beneficiary-lookups')
          .set(bearer(payer.accessToken))
          .send({ account_number: payee.accountNumber }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(5);
    expect(results.filter((r) => r.status === 429)).toHaveLength(10);
    const n = await ctx.owner.query(
      `SELECT count(*)::int AS n FROM app.beneficiary_lookups l
         JOIN app.payment_accounts pa ON pa.user_id = l.requester_user_id WHERE pa.id = $1`,
      [payer.accountId],
    );
    expect(n.rows[0].n).toBe(30);
  });
});

describe('pricing rules cannot overlap', () => {
  const feeInsert = (code: string, min: number, max: number | null) =>
    ctx.owner.query(
      `INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, min_amount_minor,
         max_amount_minor, rate_bp, rounding, effective_from, placeholder, justification, prepared_by,
         approved_by, approved_at)
       VALUES ($1, 1, 'INTERNAL_TRANSFER', 'CM', 'XAF', $2, $3, 0, 'DOWN', now(), true, 'test',
               'test-preparer', 'test-approver', now())`,
      [code, min, max],
    );

  it('a second approved fee rule for the same operation, period and amounts is refused', async () => {
    // The placeholder seed covers every amount from now on.
    await expect(feeInsert('OVERLAPPING_FEE', 1000, 2000)).rejects.toThrow(/fee_rules_no_overlap/);
  });

  it('a draft may overlap; approving it is refused', async () => {
    await ctx.owner.query(
      `INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, rate_bp, rounding,
         effective_from, placeholder, justification, prepared_by)
       VALUES ('DRAFT_FEE', 1, 'INTERNAL_TRANSFER', 'CM', 'XAF', 0, 'DOWN', now(), true, 'test', 'alice')`,
    );
    await expect(
      ctx.owner.query(
        "UPDATE app.fee_rules SET approved_by = 'bob', approved_at = now() WHERE rule_code = 'DRAFT_FEE'",
      ),
    ).rejects.toThrow(/fee_rules_no_overlap/);
  });

  it('the same tax code twice over the same period is refused', async () => {
    await expect(
      ctx.owner.query(
        `INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
           liable_party, collector, base, rate_bp, rounding, effective_from, placeholder, prepared_by,
           approved_by, approved_at)
         VALUES ('FICTIONAL_TAX_ON_FEE', 99, 'CM', 'INTERNAL_TRANSFER', 'XAF', 'PLACEHOLDER (test)', 'PAYER',
                 'FICTIONAL_COLLECTOR', 'FEE', 500, 'DOWN', now(), true, 'test-preparer', 'test-approver', now())`,
      ),
    ).rejects.toThrow(/tax_rules_no_overlap/);
  });
});

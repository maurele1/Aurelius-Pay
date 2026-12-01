import { describe, expect, it } from 'vitest';
import { bearer, type SignedUpUser, signUpActive, useApi } from '../../e2e/src/harness.js';
import { quoteFor } from '../../e2e/src/invoices-harness.js';
import { authorize, fund, order, proofs } from '../../e2e/src/payments-harness.js';

/**
 * Proximity sessions in the database (ADR-0020): only the allowed moves, one direction that
 * matches the roles, never deleted, and paid at most once whatever the application does.
 */
const { ctx, http } = useApi();

async function readySession() {
  const receiver = await signUpActive(http);
  const payer = await signUpActive(http);
  await fund(ctx.owner, payer.accountId!, 10_000n);
  const opened = await http()
    .post('/v1/proximity-sessions')
    .set(bearer(receiver.accessToken))
    .send({})
    .expect(201);
  const id = opened.body.session_id as string;
  await http()
    .post('/v1/proximity-sessions/join')
    .set(bearer(payer.accessToken))
    .send({ reference: opened.body.reference })
    .expect(200);
  const choose = (user: SignedUpUser, role: string) =>
    http()
      .post(`/v1/proximity-sessions/${id}/role`)
      .set(bearer(user.accessToken))
      .send({ role })
      .expect(200);
  await choose(receiver, 'RECEIVE');
  await choose(payer, 'PAY');
  return { id, receiver, payer };
}

async function paidSession() {
  const s = await readySession();
  const found = await http()
    .post('/v1/beneficiary-lookups')
    .set(bearer(s.payer.accessToken))
    .send({ proximity_session_id: s.id })
    .expect(201);
  const q = await quoteFor(http, s.payer, found.body.beneficiary_lookup_id as string, '500');
  const orderId = await order(http, s.payer, q.body.quote_id as string);
  const res = await authorize(http, s.payer, orderId, await proofs(http, s.payer, orderId));
  expect(res.status).toBe(201);
  return { ...s, orderId };
}

describe('proximity sessions in the database', () => {
  it('never changes the parties or the direction, never deletes, never reopens', async () => {
    const { id, orderId } = await paidSession();
    const s = await ctx.owner.query(
      'SELECT status, paid_order_id FROM app.proximity_sessions WHERE id = $1',
      [id],
    );
    expect(s.rows[0]).toEqual({ status: 'COMPLETED', paid_order_id: orderId });
    await expect(
      ctx.owner.query('UPDATE app.proximity_sessions SET amount_minor = 1 WHERE id = $1', [id]),
    ).rejects.toThrow(/INVALID_STATUS_TRANSITION/);
    await expect(
      ctx.owner.query('DELETE FROM app.proximity_sessions WHERE id = $1', [id]),
    ).rejects.toThrow(/never deleted/);
    await expect(
      ctx.owner.query(
        "UPDATE app.proximity_sessions SET status = 'CANCELLED', paid_order_id = NULL WHERE id = $1",
        [id],
      ),
    ).rejects.toThrow(/INVALID_STATUS_TRANSITION/);
    const idx = await ctx.owner.query(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'payment_orders_proximity_paid_once_idx'",
    );
    expect(idx.rows[0].indexdef).toMatch(/UNIQUE INDEX .*\(proximity_session_id\) WHERE/);
  });

  it('refuses a direction that does not match the roles, and swapping the payer', async () => {
    const { id } = await readySession();
    await expect(
      ctx.owner.query(
        `UPDATE app.proximity_sessions
            SET payer_account_id = payee_account_id, payee_account_id = payer_account_id
          WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/INVALID_STATUS_TRANSITION/);
    // Even bypassing the guard, the table constraint keeps payer and roles together.
    const client = await ctx.owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await expect(
        client.query(
          `UPDATE app.proximity_sessions
              SET payer_account_id = payee_account_id, payee_account_id = payer_account_id
            WHERE id = $1`,
          [id],
        ),
      ).rejects.toThrow(/check constraint/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('refuses an order through a session from anyone but its payer', async () => {
    const { id, receiver } = await readySession();
    const other = await signUpActive(http);
    await fund(ctx.owner, other.accountId!, 10_000n);
    // A plain quote of another user to the same receiver, copied with the session id.
    const lookup = await http()
      .post('/v1/beneficiary-lookups')
      .set(bearer(other.accessToken))
      .send({ account_number: receiver.accountNumber })
      .expect(201);
    const q = await quoteFor(http, other, lookup.body.beneficiary_lookup_id as string, '500');
    await expect(
      ctx.owner.query(
        `INSERT INTO app.payment_orders (user_id, quote_id, operation_type, payer_account_id,
           payee_account_id, currency, principal_minor, fee_minor, tax_total_minor,
           total_debit_minor, status, proximity_session_id)
         SELECT user_id, id, operation_type, payer_account_id, payee_account_id, currency,
                principal_minor, fee_minor, tax_total_minor, total_debit_minor,
                'AWAITING_AUTHORIZATION', $2
           FROM app.payment_quotes WHERE id = $1`,
        [q.body.quote_id, id],
      ),
    ).rejects.toThrow(/SESSION_INVALID/);
  });
});

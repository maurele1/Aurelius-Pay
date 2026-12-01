import { describe, expect, it } from 'vitest';
import { generateAccountNumber } from '../../../services/api/src/accounts/account-number.js';
import { createOrg, grant, linkBusiness } from './business-harness.js';
import { bearer, type Http, type SignedUpUser, signUpActive, useApi } from './harness.js';
import { quoteFor } from './invoices-harness.js';
import { authorize, balanceOf, fund, idem, order, proofs } from './payments-harness.js';

/**
 * Payment requests of the AP card (guide p. 10, ADR-0019): T07, T08, T09, T19, T20, T21, T22.
 * Opening, declining or cancelling never moves money; paying goes through the usual quote and PIN,
 * and a request is paid at most once. Effects are checked in the ledger too.
 */
const { ctx, http } = useApi();

function ask(
  h: Http,
  creator: SignedUpUser,
  payer: string,
  amount: string,
  extra: Record<string, unknown> = {},
  key = idem(),
) {
  return h()
    .post('/v1/payment-requests')
    .set(bearer(creator.accessToken))
    .set(key)
    .send({ payer_account_number: payer, amount_minor: amount, currency: 'XAF', ...extra });
}

function openRequest(h: Http, payer: SignedUpUser, requestId: string) {
  return h()
    .post('/v1/beneficiary-lookups')
    .set(bearer(payer.accessToken))
    .send({ payment_request_id: requestId });
}

async function payRequest(payer: SignedUpUser, requestId: string, amount: string) {
  const found = await openRequest(http, payer, requestId).expect(201);
  const q = await quoteFor(http, payer, found.body.beneficiary_lookup_id as string, amount);
  expect(q.status).toBe(201);
  const orderId = await order(http, payer, q.body.quote_id as string);
  const res = await authorize(http, payer, orderId, await proofs(http, payer, orderId));
  return { quote: q.body, orderId, res };
}

async function people(amount = 10_000n) {
  const creator = await signUpActive(http);
  const payer = await signUpActive(http);
  await fund(ctx.owner, payer.accountId!, amount);
  return { creator, payer };
}

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

/** Moves a request's expiry into the past, bypassing its guard (test only, as the owner). */
async function expire(requestId: string) {
  const client = await ctx.owner.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query(
      `UPDATE app.payment_requests SET created_at = now() - interval '2 hours',
              expires_at = now() - interval '1 second' WHERE id = $1`,
      [requestId],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

describe('payment requests', () => {
  it('asks, opens without debit, then pays once with the PIN: request PAID after the posting (T07)', async () => {
    const { creator, payer } = await people();
    const created = await ask(http, creator, payer.accountNumber!, '500', {
      reason: 'Part du taxi',
    }).expect(201);
    expect(created.body).toMatchObject({
      direction: 'OUTGOING',
      status: 'OPEN',
      amount_minor: '500',
      reason: 'Part du taxi',
      payee: { account_kind: 'PERSONAL' },
    });
    const id = created.body.request_id as string;

    const inbox = await http()
      .get('/v1/payment-requests?box=incoming')
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(inbox.body.requests).toEqual([
      expect.objectContaining({ request_id: id, direction: 'INCOMING', status: 'OPEN' }),
    ]);
    // The payer never sees the creator's full AP code or anything private.
    expect(inbox.body.requests[0].payer).not.toHaveProperty('ap_code_display');

    // Opening is not paying.
    const before = await balanceOf(http, payer);
    const opened = await openRequest(http, payer, id).expect(201);
    expect(opened.body.payment_request).toEqual({
      request_id: id,
      amount_minor: '500',
      reason: 'Part du taxi',
    });
    expect(await balanceOf(http, payer)).toEqual(before);

    // The amount is the one requested.
    const wrong = await quoteFor(http, payer, opened.body.beneficiary_lookup_id as string, '400');
    expect(wrong.status).toBe(400);

    const paid = await payRequest(payer, id, '500');
    expect(paid.res.status).toBe(201);
    expect(paid.res.body).toMatchObject({
      status: 'COMPLETED',
      operation_type: 'INTERNAL_TRANSFER',
    });
    expect(paid.quote).toMatchObject({ payment_request_id: id });
    const total = BigInt(paid.quote.total_debit_minor as string);
    expect((await balanceOf(http, payer)).available).toBe(10_000n - total);
    expect((await balanceOf(http, creator)).available).toBe(500n);

    const seen = await http()
      .get(`/v1/payment-requests/${id}`)
      .set(bearer(creator.accessToken))
      .expect(200);
    expect(seen.body).toMatchObject({ status: 'PAID', paid_order_id: paid.orderId });
    await openRequest(http, payer, id).expect(409);
    await verifyLedger();
  });

  it('a cashier asks for the shop: the shop account is credited as a merchant payment', async () => {
    const owner = await linkBusiness(http, await signUpActive(http));
    const org = await createOrg(http, owner, 'Boutique Demande SARL');
    const loc = await http()
      .post(`/v1/organizations/${org.organization_id}/locations`)
      .set(bearer(owner.businessToken))
      .send({ name: 'Akwa', address: 'Rue 1', city: 'Douala', services: ['SALES'] })
      .expect(201);
    const cashier = await signUpActive(http);
    await grant(http, owner, org.organization_id, cashier, 'CASHIER', loc.body.location_id);
    const payer = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 10_000n);

    const created = await ask(http, cashier, payer.accountNumber!, '2500', {
      payee_account_id: org.account.account_id,
    }).expect(201);
    expect(created.body.payee).toMatchObject({
      display_name: 'Boutique Demande SARL',
      account_kind: 'BUSINESS',
    });
    const paid = await payRequest(payer, created.body.request_id as string, '2500');
    expect(paid.res.body).toMatchObject({
      status: 'COMPLETED',
      operation_type: 'MERCHANT_PAYMENT',
    });
    const collections = await http()
      .get(`/v1/organizations/${org.organization_id}/collections`)
      .set(bearer(owner.businessToken))
      .expect(200);
    expect(collections.body.collections).toEqual([
      expect.objectContaining({ payment_reference: paid.orderId, amount_minor: '2500' }),
    ]);

    // Nobody can name an account they do not own or sell for.
    const stranger = await signUpActive(http);
    const refused = await ask(http, stranger, payer.accountNumber!, '100', {
      payee_account_id: org.account.account_id,
    }).expect(422);
    expect(refused.body.error.code).toBe('ACCOUNT_RESTRICTED');
    await verifyLedger();
  });

  it('declines without any debit, and the creator sees it (T08)', async () => {
    const { creator, payer } = await people();
    const id = (await ask(http, creator, payer.accountNumber!, '700').expect(201)).body
      .request_id as string;
    const before = await balanceOf(http, payer);
    const declined = await http()
      .post(`/v1/payment-requests/${id}/decline`)
      .set(bearer(payer.accessToken))
      .send({})
      .expect(200);
    expect(declined.body.status).toBe('DECLINED');
    expect(await balanceOf(http, payer)).toEqual(before);
    const seen = await http()
      .get(`/v1/payment-requests/${id}`)
      .set(bearer(creator.accessToken))
      .expect(200);
    expect(seen.body.status).toBe('DECLINED');
    const reopened = await openRequest(http, payer, id).expect(409);
    expect(reopened.body.error.details).toMatchObject({ reason: 'REQUEST_NOT_PAYABLE' });
  });

  it('refuses to pay a request that expired before the authorization, with no debit (T09)', async () => {
    const { creator, payer } = await people();
    const id = (await ask(http, creator, payer.accountNumber!, '500').expect(201)).body
      .request_id as string;
    const found = await openRequest(http, payer, id).expect(201);
    const q = await quoteFor(http, payer, found.body.beneficiary_lookup_id as string, '500');
    const orderId = await order(http, payer, q.body.quote_id as string);
    const body = await proofs(http, payer, orderId);

    await expire(id);
    const res = await authorize(http, payer, orderId, body);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({
      reason: 'REQUEST_NOT_PAYABLE',
      request_status: 'EXPIRED',
    });
    expect((await balanceOf(http, payer)).available).toBe(10_000n);
    const seen = await http()
      .get(`/v1/payment-requests/${id}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(seen.body.status).toBe('EXPIRED');
    await openRequest(http, payer, id).expect(409);
    await verifyLedger();
  });

  it('two phones pay the same request at once: one payment, one posting (T19, T20)', async () => {
    const { creator, payer } = await people();
    const id = (await ask(http, creator, payer.accountNumber!, '1000').expect(201)).body
      .request_id as string;
    const prepared = [];
    for (let i = 0; i < 2; i++) {
      const found = await openRequest(http, payer, id).expect(201);
      const q = await quoteFor(http, payer, found.body.beneficiary_lookup_id as string, '1000');
      const orderId = await order(http, payer, q.body.quote_id as string);
      prepared.push({ orderId, body: await proofs(http, payer, orderId), key: idem() });
    }
    const results = await Promise.all(
      prepared.map((p) => authorize(http, payer, p.orderId, p.body, p.key)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    // Replaying the winner with its own key gives the same order, not a new payment.
    const winner = prepared[results.findIndex((r) => r.status === 201)]!;
    const replay = await authorize(http, payer, winner.orderId, winner.body, winner.key);
    expect(replay.body.order_id).toBe(winner.orderId);

    const { rows } = await ctx.owner.query<{ completed: number; postings: number }>(
      `SELECT count(*) FILTER (WHERE o.status = 'COMPLETED')::int AS completed,
              count(o.journal_transaction_id)::int AS postings
         FROM app.payment_orders o WHERE o.payment_request_id = $1`,
      [id],
    );
    expect(rows[0]).toEqual({ completed: 1, postings: 1 });
    expect((await balanceOf(http, creator)).available).toBe(1000n);
    await verifyLedger();
  });

  it('shows a request only to its creator and its payer, and lets each act only on their side (T21)', async () => {
    const { creator, payer } = await people();
    const stranger = await signUpActive(http);
    const id = (await ask(http, creator, payer.accountNumber!, '300').expect(201)).body
      .request_id as string;
    for (const path of [`/v1/payment-requests/${id}`]) {
      await http().get(path).set(bearer(stranger.accessToken)).expect(404);
    }
    await openRequest(http, stranger, id).expect(409);
    await openRequest(http, creator, id).expect(409);
    await http()
      .post(`/v1/payment-requests/${id}/decline`)
      .set(bearer(creator.accessToken))
      .send({})
      .expect(404);
    await http()
      .post(`/v1/payment-requests/${id}/cancel`)
      .set(bearer(payer.accessToken))
      .expect(404);
    await http()
      .post(`/v1/payment-requests/${id}/cancel`)
      .set(bearer(stranger.accessToken))
      .expect(404);
    const cancelled = await http()
      .post(`/v1/payment-requests/${id}/cancel`)
      .set(bearer(creator.accessToken))
      .expect(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    await openRequest(http, payer, id).expect(409);
  });

  it('blocks and reports a creator: later requests look like an unknown code (T22)', async () => {
    const { creator, payer } = await people();
    const id = (await ask(http, creator, payer.accountNumber!, '100').expect(201)).body
      .request_id as string;
    await http()
      .post(`/v1/payment-requests/${id}/decline`)
      .set(bearer(payer.accessToken))
      .send({ block: true, report: true })
      .expect(200);
    const blocked = await ask(http, creator, payer.accountNumber!, '100').expect(422);
    const unknown = await ask(http, creator, generateAccountNumber('CM'), '100').expect(422);
    expect(blocked.body.error.code).toBe(unknown.body.error.code);
    expect(blocked.body.error.message).toBe(unknown.body.error.message);
    const { rows } = await ctx.owner.query(
      'SELECT reported FROM app.payment_request_blocks WHERE user_id = $1',
      [
        (
          await ctx.owner.query('SELECT user_id FROM app.payment_accounts WHERE id = $1', [
            payer.accountId,
          ])
        ).rows[0].user_id,
      ],
    );
    expect(rows).toEqual([{ reported: true }]);
  });

  it('caps open requests per pair and keeps one request per Idempotency-Key (T22, idempotency)', async () => {
    const { creator, payer } = await people();
    const key = idem();
    const a = await ask(http, creator, payer.accountNumber!, '100', {}, key).expect(201);
    const again = await ask(http, creator, payer.accountNumber!, '100', {}, key).expect(201);
    expect(again.body.request_id).toBe(a.body.request_id);
    const conflict = await ask(http, creator, payer.accountNumber!, '200', {}, key).expect(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

    await ask(http, creator, payer.accountNumber!, '100').expect(201);
    await ask(http, creator, payer.accountNumber!, '100').expect(201);
    const capped = await ask(http, creator, payer.accountNumber!, '100').expect(429);
    expect(capped.body.error.code).toBe('RATE_LIMITED');
    // Asking yourself is refused like an unknown code.
    await ask(http, creator, creator.accountNumber!, '100').expect(422);
  });

  it('closes requests with the flag, and never debits on the way (rollback)', async () => {
    const { creator, payer } = await people();
    const id = (await ask(http, creator, payer.accountNumber!, '100').expect(201)).body
      .request_id as string;
    await ctx.owner.query(
      "UPDATE app.feature_flags SET enabled = false WHERE key = 'payment_requests_enabled'",
    );
    try {
      const closed = await ask(http, creator, payer.accountNumber!, '100').expect(403);
      expect(closed.body.error.details).toMatchObject({ reason: 'FEATURE_DISABLED' });
      await openRequest(http, payer, id).expect(409);
      // Existing requests stay readable.
      await http().get(`/v1/payment-requests/${id}`).set(bearer(payer.accessToken)).expect(200);
    } finally {
      await ctx.owner.query(
        "UPDATE app.feature_flags SET enabled = true WHERE key = 'payment_requests_enabled'",
      );
    }
    expect((await balanceOf(http, payer)).available).toBe(10_000n);
  });
});

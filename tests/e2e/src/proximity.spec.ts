import { describe, expect, it } from 'vitest';
import { createOrg, grant, linkBusiness } from './business-harness.js';
import { bearer, type SignedUpUser, signUpActive, useApi } from './harness.js';
import { quoteFor } from './invoices-harness.js';
import { authorize, balanceOf, fund, idem, order, proofs } from './payments-harness.js';

/**
 * Proximity sessions of the AP card (guide p. 11-12, ADR-0020): T10, T11 (server side, by QR
 * rendezvous), T24. A session pairs two people and fixes one direction; it never debits, and the
 * payer still pays with a quote, the PIN and the passkey. Effects are checked in the ledger too.
 */
const { ctx, http } = useApi();

function open(user: SignedUpUser, body: Record<string, unknown> = {}) {
  return http().post('/v1/proximity-sessions').set(bearer(user.accessToken)).send(body);
}

function join(user: SignedUpUser, reference: string, extra: Record<string, unknown> = {}) {
  return http()
    .post('/v1/proximity-sessions/join')
    .set(bearer(user.accessToken))
    .send({ reference, ...extra });
}

function role(user: SignedUpUser, id: string, body: Record<string, unknown>) {
  return http().post(`/v1/proximity-sessions/${id}/role`).set(bearer(user.accessToken)).send(body);
}

function see(user: SignedUpUser, id: string) {
  return http().get(`/v1/proximity-sessions/${id}`).set(bearer(user.accessToken));
}

function lookupSession(user: SignedUpUser, id: string) {
  return http()
    .post('/v1/beneficiary-lookups')
    .set(bearer(user.accessToken))
    .send({ proximity_session_id: id });
}

/** A opens and shows the QR, B scans it: both paired. */
async function pair(a: SignedUpUser, b: SignedUpUser, body: Record<string, unknown> = {}) {
  const opened = await open(a, body).expect(201);
  const joined = await join(b, opened.body.reference as string).expect(200);
  return { id: opened.body.session_id as string, opened: opened.body, joined: joined.body };
}

async function people(amount = 10_000n) {
  const receiver = await signUpActive(http);
  const payer = await signUpActive(http);
  await fund(ctx.owner, payer.accountId!, amount);
  return { receiver, payer };
}

async function payThrough(payer: SignedUpUser, id: string, amount: string) {
  const found = await lookupSession(payer, id).expect(201);
  const q = await quoteFor(http, payer, found.body.beneficiary_lookup_id as string, amount);
  expect(q.status).toBe(201);
  const orderId = await order(http, payer, q.body.quote_id as string);
  const res = await authorize(http, payer, orderId, await proofs(http, payer, orderId));
  return { quote: q.body, orderId, res };
}

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

/** Moves a session's window, bypassing its guard (test only, as the owner). */
async function setExpiry(id: string, sql: string) {
  const client = await ctx.owner.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query(
      `UPDATE app.proximity_sessions SET created_at = now() - interval '1 hour',
              expires_at = ${sql} WHERE id = $1`,
      [id],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

describe('proximity sessions', () => {
  it('pairs by QR, shows each the other, fixes one direction, then the payer pays once (T11)', async () => {
    const { receiver, payer } = await people();
    const opened = await open(receiver).expect(201);
    expect(opened.body).toMatchObject({
      channel: 'QR',
      status: 'WAITING',
      side: 'INITIATOR',
      partner: null,
      direction: null,
    });
    const reference = opened.body.reference as string;
    expect(reference).toMatch(/^PX[0-9A-HJKMNP-TV-Z]{20}$/);
    // The QR carries only the opaque reference: no name, no AP code, no amount.
    expect(opened.body.qr_payload).toBe(`aurelius:meet?v=1&ref=${reference}`);
    expect(opened.body.qr_payload).not.toContain(receiver.accountNumber!);
    const id = opened.body.session_id as string;
    // Only a hash of the reference is stored.
    const stored = await ctx.owner.query<{ reference_hash: string }>(
      'SELECT reference_hash FROM app.proximity_sessions WHERE id = $1',
      [id],
    );
    expect(stored.rows[0]!.reference_hash).not.toContain(reference);

    const joined = await join(payer, reference).expect(200);
    expect(joined.body).toMatchObject({
      session_id: id,
      status: 'PAIRED',
      side: 'JOINER',
      partner: { account_kind: 'PERSONAL', role: null },
    });
    const forReceiver = await see(receiver, id).expect(200);
    expect(forReceiver.body.partner).toMatchObject({ account_kind: 'PERSONAL' });
    expect(forReceiver.body).not.toHaveProperty('reference');

    // Nothing to pay before the direction is set.
    await lookupSession(payer, id).expect(409);

    // The receiver asks an amount, the payer chooses Pay: one direction.
    const asked = await role(receiver, id, { role: 'RECEIVE', amount_minor: '1500' }).expect(200);
    expect(asked.body).toMatchObject({ status: 'PAIRED', me: { role: 'RECEIVE' } });
    const ready = await role(payer, id, { role: 'PAY' }).expect(200);
    expect(ready.body).toMatchObject({ status: 'READY', direction: 'PAY', amount_minor: '1500' });
    expect((await see(receiver, id).expect(200)).body.direction).toBe('RECEIVE');
    // Choosing again is the same answer; changing sides is refused.
    await role(payer, id, { role: 'PAY' }).expect(200);
    const flip = await role(receiver, id, { role: 'PAY' }).expect(409);
    expect(flip.body.error.details).toMatchObject({ reason: 'DIRECTION_ALREADY_SET' });
    // Only the payer opens the payment.
    await lookupSession(receiver, id).expect(409);

    const before = await balanceOf(http, payer);
    const found = await lookupSession(payer, id).expect(201);
    expect(found.body.proximity).toEqual({ session_id: id, amount_minor: '1500' });
    expect(await balanceOf(http, payer)).toEqual(before);
    const wrong = await quoteFor(http, payer, found.body.beneficiary_lookup_id as string, '1400');
    expect(wrong.status).toBe(400);

    const paid = await payThrough(payer, id, '1500');
    expect(paid.res.status).toBe(201);
    expect(paid.res.body).toMatchObject({
      status: 'COMPLETED',
      operation_type: 'INTERNAL_TRANSFER',
    });
    expect(paid.quote).toMatchObject({ proximity_session_id: id });
    const total = BigInt(paid.quote.total_debit_minor as string);
    expect((await balanceOf(http, payer)).available).toBe(10_000n - total);
    expect((await balanceOf(http, receiver)).available).toBe(1500n);

    // The same financial reference on both phones.
    for (const user of [payer, receiver]) {
      const seen = await see(user, id).expect(200);
      expect(seen.body).toMatchObject({
        status: 'COMPLETED',
        order: { order_id: paid.orderId, status: 'COMPLETED' },
      });
    }
    await lookupSession(payer, id).expect(409);
    await verifyLedger();
  });

  it('both choose Receive: refused, nothing to pay, until one chooses Pay (T10)', async () => {
    const { receiver, payer } = await people();
    const { id } = await pair(receiver, payer);
    await role(receiver, id, { role: 'RECEIVE' }).expect(200);
    const same = await role(payer, id, { role: 'RECEIVE' }).expect(409);
    expect(same.body.error.details).toMatchObject({ reason: 'SAME_ROLE', partner_role: 'RECEIVE' });
    const seen = await see(payer, id).expect(200);
    expect(seen.body).toMatchObject({
      status: 'PAIRED',
      direction: null,
      me: { role: null },
      partner: { role: 'RECEIVE' },
    });
    await lookupSession(payer, id).expect(409);
    await lookupSession(receiver, id).expect(409);
    // Concurrent "Pay" from both: one direction only.
    const both = await Promise.all([
      role(receiver, id, { role: 'PAY' }),
      role(payer, id, { role: 'PAY' }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const after = await see(payer, id).expect(200);
    expect(after.body.status).toBe(both[1].status === 200 ? 'READY' : 'PAIRED');
    // Only the receiver asks an amount.
    const asks = await role(payer, id, { role: 'PAY', amount_minor: '10' }).expect(400);
    expect(asks.body.error.code).toBe('VALIDATION_FAILED');
    expect((await balanceOf(http, payer)).available).toBe(10_000n);
    const { rows } = await ctx.owner.query(
      'SELECT 1 FROM app.payment_orders WHERE proximity_session_id = $1',
      [id],
    );
    expect(rows).toEqual([]);
  });

  it('rejects malformed, unknown, expired, used or own references; no partner, no debit (T24)', async () => {
    const { receiver, payer } = await people();
    const third = await signUpActive(http);
    for (const bad of ['aurelius:meet?v=1&ref=PX123', 'PX' + 'I'.repeat(20), 'x'.repeat(64)]) {
      const res = await join(payer, bad).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
    await join(payer, 'PX' + '0'.repeat(20)).expect(404);

    // Own session.
    const mine = await open(receiver).expect(201);
    await join(receiver, mine.body.reference as string).expect(404);

    // Expired before anyone joined.
    await setExpiry(mine.body.session_id as string, "now() - interval '1 second'");
    await join(payer, mine.body.reference as string).expect(404);
    expect((await see(receiver, mine.body.session_id as string)).body.status).toBe('EXPIRED');

    // Already joined: a third phone cannot take it; the same phone gets the same answer.
    const { id, opened } = await pair(receiver, payer);
    await join(third, opened.reference as string).expect(404);
    await join(payer, opened.reference as string).expect(200);
    await see(third, id).expect(404);
    await role(third, id, { role: 'PAY' }).expect(404);
    await lookupSession(third, id).expect(409);

    // A READY session whose window ended: no lookup, no order.
    await role(receiver, id, { role: 'RECEIVE' }).expect(200);
    await role(payer, id, { role: 'PAY' }).expect(200);
    await setExpiry(id, "now() - interval '1 second'");
    const late = await lookupSession(payer, id).expect(409);
    expect(late.body.error.details).toMatchObject({ reason: 'SESSION_NOT_ACTIVE' });
    expect((await balanceOf(http, payer)).available).toBe(10_000n);
  });

  it('is bound to the device that joined: the same person from another device sees nothing', async () => {
    const { receiver, payer } = await people();
    const { id } = await pair(receiver, payer);
    // Simulate a second passkey of the receiver and move the session to it (owner, test only).
    const other = await ctx.owner.query<{ id: string }>(
      `INSERT INTO app.device_credentials (user_id, credential_id, public_key)
       SELECT user_id, 'other-device-' || gen_random_uuid(), '\\x00'
         FROM app.payment_accounts WHERE id = $1 RETURNING id`,
      [receiver.accountId],
    );
    const client = await ctx.owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(
        'UPDATE app.proximity_sessions SET initiator_credential_id = $2 WHERE id = $1',
        [id, other.rows[0]!.id],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await see(receiver, id).expect(404);
    await role(receiver, id, { role: 'RECEIVE' }).expect(404);
    await see(payer, id).expect(200);
  });

  it('a cashier receives for the shop: merchant payment; a shop account cannot pay', async () => {
    const owner = await linkBusiness(http, await signUpActive(http));
    const org = await createOrg(http, owner, 'Boutique Proximite SARL');
    const loc = await http()
      .post(`/v1/organizations/${org.organization_id}/locations`)
      .set(bearer(owner.businessToken))
      .send({ name: 'Bonanjo', address: 'Rue 2', city: 'Douala', services: ['SALES'] })
      .expect(201);
    const cashier = await signUpActive(http);
    await grant(http, owner, org.organization_id, cashier, 'CASHIER', loc.body.location_id);
    const payer = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 10_000n);

    const { id, joined } = await pair(cashier, payer, { account_id: org.account.account_id });
    expect(joined.partner).toMatchObject({
      display_name: 'Boutique Proximite SARL',
      account_kind: 'BUSINESS',
    });
    const refused = await role(cashier, id, { role: 'PAY' }).expect(422);
    expect(refused.body.error.code).toBe('ACCOUNT_RESTRICTED');
    await role(cashier, id, { role: 'RECEIVE' }).expect(200);
    await role(payer, id, { role: 'PAY' }).expect(200);
    const paid = await payThrough(payer, id, '2500');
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

    // Nobody can act for an account they do not own or sell for.
    const stranger = await signUpActive(http);
    const denied = await open(stranger, { account_id: org.account.account_id }).expect(422);
    expect(denied.body.error.code).toBe('ACCOUNT_RESTRICTED');
    await verifyLedger();
  });

  it('two payments through one session at once: one posting only', async () => {
    const { receiver, payer } = await people();
    const { id } = await pair(receiver, payer);
    await role(receiver, id, { role: 'RECEIVE' }).expect(200);
    await role(payer, id, { role: 'PAY' }).expect(200);
    const prepared = [];
    for (let i = 0; i < 2; i++) {
      const found = await lookupSession(payer, id).expect(201);
      const q = await quoteFor(http, payer, found.body.beneficiary_lookup_id as string, '1000');
      const orderId = await order(http, payer, q.body.quote_id as string);
      prepared.push({ orderId, body: await proofs(http, payer, orderId), key: idem() });
    }
    const results = await Promise.all(
      prepared.map((p) => authorize(http, payer, p.orderId, p.body, p.key)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const { rows } = await ctx.owner.query<{ completed: number; postings: number }>(
      `SELECT count(*) FILTER (WHERE o.status = 'COMPLETED')::int AS completed,
              count(o.journal_transaction_id)::int AS postings
         FROM app.payment_orders o WHERE o.proximity_session_id = $1`,
      [id],
    );
    expect(rows[0]).toEqual({ completed: 1, postings: 1 });
    expect((await balanceOf(http, receiver)).available).toBe(1000n);
    await verifyLedger();
  });

  it('an order created in the window completes after the session expired; cancel then refused', async () => {
    const { receiver, payer } = await people();
    const { id } = await pair(receiver, payer);
    await role(receiver, id, { role: 'RECEIVE' }).expect(200);
    await role(payer, id, { role: 'PAY' }).expect(200);
    const found = await lookupSession(payer, id).expect(201);
    const q = await quoteFor(http, payer, found.body.beneficiary_lookup_id as string, '800');
    const orderId = await order(http, payer, q.body.quote_id as string);
    const body = await proofs(http, payer, orderId);
    // The window ends after the order was created, before the PIN.
    await setExpiry(id, 'clock_timestamp()');
    const res = await authorize(http, payer, orderId, body);
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('COMPLETED');
    const closed = await http()
      .post(`/v1/proximity-sessions/${id}/cancel`)
      .set(bearer(receiver.accessToken))
      .expect(409);
    expect(closed.body.error.details).toMatchObject({ reason: 'SESSION_NOT_ACTIVE' });
    await verifyLedger();
  });

  it('either participant cancels before paying: no payment possible afterwards', async () => {
    const { receiver, payer } = await people();
    const { id } = await pair(receiver, payer);
    await role(receiver, id, { role: 'RECEIVE' }).expect(200);
    await role(payer, id, { role: 'PAY' }).expect(200);
    const found = await lookupSession(payer, id).expect(201);
    const q = await quoteFor(http, payer, found.body.beneficiary_lookup_id as string, '500');
    const cancelled = await http()
      .post(`/v1/proximity-sessions/${id}/cancel`)
      .set(bearer(receiver.accessToken))
      .expect(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    // Cancelling twice is the same answer.
    await http()
      .post(`/v1/proximity-sessions/${id}/cancel`)
      .set(bearer(payer.accessToken))
      .expect(200);
    const late = await http()
      .post('/v1/payment-orders')
      .set(bearer(payer.accessToken))
      .set(idem())
      .send({ quote_id: q.body.quote_id })
      .expect(409);
    expect(late.body.error.details).toMatchObject({ reason: 'SESSION_NOT_ACTIVE' });
    await lookupSession(payer, id).expect(409);
    expect((await balanceOf(http, payer)).available).toBe(10_000n);
  });

  it('closes with its flag; Bluetooth stays closed (rollback)', async () => {
    const { receiver, payer } = await people();
    const ble = await open(receiver, { channel: 'BLE' }).expect(403);
    expect(ble.body.error.details).toMatchObject({
      reason: 'FEATURE_DISABLED',
      feature: 'proximity_ble_enabled',
    });
    const { id } = await pair(receiver, payer);
    await ctx.owner.query(
      "UPDATE app.feature_flags SET enabled = false WHERE key = 'proximity_sessions_enabled'",
    );
    try {
      const closed = await open(receiver).expect(403);
      expect(closed.body.error.details).toMatchObject({ reason: 'FEATURE_DISABLED' });
      await role(receiver, id, { role: 'RECEIVE' }).expect(403);
      // Existing sessions stay readable.
      await see(payer, id).expect(200);
    } finally {
      await ctx.owner.query(
        "UPDATE app.feature_flags SET enabled = true WHERE key = 'proximity_sessions_enabled'",
      );
    }
    expect((await balanceOf(http, payer)).available).toBe(10_000n);
  });
});

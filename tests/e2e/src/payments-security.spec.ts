import { describe, expect, it, vi } from 'vitest';
import { checkDigits } from '../../../services/api/src/accounts/account-number.js';
import { bearer, login, signUpActive, useApi } from './harness.js';
import {
  authorize,
  balanceOf,
  fund,
  idem,
  lookup,
  order,
  pay,
  proofs,
  quote,
  verifyPin,
} from './payments-harness.js';

const { ctx, http } = useApi();

async function funded(amount = 100_000n) {
  const payer = await signUpActive(http);
  const payee = await signUpActive(http);
  await fund(ctx.owner, payer.accountId!, amount);
  return { payer, payee };
}

async function prepared(amount = '1000') {
  const { payer, payee } = await funded();
  const q = await quote(http, payer, payee, amount);
  const orderId = await order(http, payer, q.quote_id);
  return { payer, payee, q, orderId };
}

describe('payment authorization proofs', () => {
  it('a proof is single use: replaying it, even with a new Idempotency-Key, is refused', async () => {
    const { payer, orderId } = await prepared();
    const body = await proofs(http, payer, orderId);
    // First attempt fails for another reason (wrong quote hash) but still burns the proof.
    await authorize(http, payer, orderId, { ...body, quote_hash: 'f'.repeat(64) }).expect(401);
    const replay = await authorize(http, payer, orderId, body).expect(401);
    expect(replay.body.error.code).toBe('AUTHORIZATION_REQUIRED');
    const fresh = await authorize(http, payer, orderId, await proofs(http, payer, orderId));
    expect(fresh.status).toBe(201);
  });

  it("another user cannot use or burn someone else's proof", async () => {
    const { payer, payee, orderId } = await prepared();
    const body = await proofs(http, payer, orderId);
    const res = await authorize(http, payee, orderId, body).expect(401);
    expect(res.body.error.code).toBe('AUTHORIZATION_REQUIRED');
    // The payer's proof is still intact.
    expect((await authorize(http, payer, orderId, body)).status).toBe(201);
  });

  it('a proof is bound to its order', async () => {
    const { payer, payee } = await funded();
    const q1 = await quote(http, payer, payee, '1000');
    const q2 = await quote(http, payer, payee, '1000');
    const o1 = await order(http, payer, q1.quote_id);
    const o2 = await order(http, payer, q2.quote_id);
    const forO1 = await proofs(http, payer, o1);
    const res = await authorize(http, payer, o2, { ...forO1, quote_hash: q2.quote_hash }).expect(
      401,
    );
    expect(res.body.error.code).toBe('AUTHORIZATION_REQUIRED');
  });

  it('the passkey must sign this challenge, with this device', async () => {
    const { payer, orderId } = await prepared();
    const a = await verifyPin(http, payer, orderId).expect(201);
    const b = await verifyPin(http, payer, orderId).expect(201);
    // Signature over challenge B presented with proof A.
    await authorize(http, payer, orderId, {
      quote_hash: a.body.quote_hash,
      challenge_id: a.body.challenge_id,
      pin_verification_token: a.body.pin_verification_token,
      device_assertion: payer.authenticator.assert(b.body.options),
    }).expect(401);
    // Another person's passkey cannot sign for this payer.
    const stranger = await signUpActive(http);
    const c = await verifyPin(http, payer, orderId).expect(201);
    await authorize(http, payer, orderId, {
      quote_hash: c.body.quote_hash,
      challenge_id: c.body.challenge_id,
      pin_verification_token: c.body.pin_verification_token,
      device_assertion: stranger.authenticator.assert(c.body.options),
    }).expect(401);
    // The challenge commits to the quote: it is not the random login kind.
    expect(b.body.options.allowCredentials).toEqual([
      expect.objectContaining({ id: payer.authenticator.id }),
    ]);
  });

  it('an expired proof is refused', async () => {
    const { payer, orderId } = await prepared();
    const body = await proofs(http, payer, orderId);
    await ctx.owner.query(
      "UPDATE app.transaction_proofs SET expires_at = now() - interval '1 second' WHERE id = $1",
      [body.challenge_id],
    );
    await authorize(http, payer, orderId, body).expect(401);
  });

  it('a wrong PIN gives no proof and counts toward the lockout', async () => {
    const { payer, orderId } = await prepared();
    const res = await verifyPin(http, payer, orderId, '000001').expect(422);
    expect(res.body.error.code).toBe('PIN_INVALID');
    expect(res.body).not.toHaveProperty('pin_verification_token');
    const row = await ctx.owner.query(
      'SELECT failed_attempts FROM app.pin_verifiers v JOIN app.payment_accounts a ON a.user_id = v.user_id WHERE a.id = $1',
      [payer.accountId],
    );
    expect(row.rows[0].failed_attempts).toBe(1);
  });

  it('changing the PIN invalidates proofs obtained with the old one', async () => {
    const { payer, orderId } = await prepared();
    const body = await proofs(http, payer, orderId);
    await http()
      .post('/v1/security/pin/change')
      .set(bearer(payer.accessToken))
      .send({ current_pin: '483920', new_pin: '602817', new_pin_confirmation: '602817' })
      .expect(200);
    await authorize(http, payer, orderId, body).expect(401);
  });

  it('the PIN never appears in responses, logs or stored rows', async () => {
    const written: string[] = [];
    const capture = (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    };
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    const bodies: string[] = [];
    try {
      const { payer, orderId } = await prepared();
      const bad = await verifyPin(http, payer, orderId, '738261');
      const good = await verifyPin(http, payer, orderId);
      bodies.push(JSON.stringify(bad.body), JSON.stringify(good.body));
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    for (const text of [...bodies, written.join('')]) {
      expect(text).not.toContain('738261');
      expect(text).not.toContain('483920');
    }
    const dump = await ctx.owner.query(
      `SELECT string_agg(t, ' ') AS all FROM (
         SELECT row_to_json(x)::text AS t FROM app.transaction_proofs x
         UNION ALL SELECT row_to_json(x)::text FROM app.audit_events x
         UNION ALL SELECT row_to_json(x)::text FROM app.idempotency_keys x) s`,
    );
    // Random UUIDs can contain the six digits by chance; the PIN would never sit inside one.
    const stored = (dump.rows[0].all as string).replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      '',
    );
    expect(stored).not.toContain('483920');
  });
});

describe('quotes and orders', () => {
  it('quote expiry: no PIN step, and the order becomes EXPIRED', async () => {
    const { payer, q, orderId } = await prepared();
    // Test-only: move the expiry into the past (the table is append-only for the API).
    const c = await ctx.owner.connect();
    try {
      await c.query("SET session_replication_role = 'replica'");
      await c.query(
        "UPDATE app.payment_quotes SET expires_at = now() - interval '1 second' WHERE id = $1",
        [q.quote_id],
      );
    } finally {
      await c.query("SET session_replication_role = 'origin'");
      c.release();
    }
    const res = await verifyPin(http, payer, orderId).expect(422);
    expect(res.body.error.code).toBe('QUOTE_EXPIRED');
    const o = await http()
      .get(`/v1/payment-orders/${orderId}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(o.body).toMatchObject({ status: 'EXPIRED', status_reason: 'QUOTE_EXPIRED' });
  });

  it('the client cannot set fees, taxes or totals', async () => {
    const { payer, payee } = await funded();
    const lookupId = await lookup(http, payer, payee);
    const res = await http()
      .post('/v1/payment-quotes')
      .set(bearer(payer.accessToken))
      .set(idem())
      .send({
        payer_account_id: payer.accountId,
        beneficiary_lookup_id: lookupId,
        amount_minor: '1000',
        currency: 'XAF',
        fee_minor: '0',
        total_debit_minor: '1000',
      })
      .expect(400);
    expect(res.body.error.details.fields).toEqual(expect.arrayContaining(['(body)']));
  });

  it('amounts are positive integer strings only', async () => {
    const { payer, payee } = await funded();
    const lookupId = await lookup(http, payer, payee);
    for (const amount of [1000, '0', '-5', '10.5', '1e3', '', '99999999999999999999']) {
      await http()
        .post('/v1/payment-quotes')
        .set(bearer(payer.accessToken))
        .set(idem())
        .send({
          payer_account_id: payer.accountId,
          beneficiary_lookup_id: lookupId,
          amount_minor: amount,
          currency: 'XAF',
        })
        .expect(400);
    }
  });

  it('above the per-payment limit: LIMIT_EXCEEDED with the relevant limit', async () => {
    const { payer, payee } = await funded();
    const lookupId = await lookup(http, payer, payee);
    const res = await http()
      .post('/v1/payment-quotes')
      .set(bearer(payer.accessToken))
      .set(idem())
      .send({
        payer_account_id: payer.accountId,
        beneficiary_lookup_id: lookupId,
        amount_minor: '500001',
        currency: 'XAF',
      })
      .expect(422);
    expect(res.body.error).toMatchObject({
      code: 'LIMIT_EXCEEDED',
      details: { limit: 'PER_OPERATION', max_minor: '500000' },
    });
  });

  it('the per-payment limit applies to the total with fees and taxes, already at the quote', async () => {
    const { payer, payee } = await funded();
    const lookupId = await lookup(http, payer, payee);
    const ask = (amount: string) =>
      http().post('/v1/payment-quotes').set(bearer(payer.accessToken)).set(idem()).send({
        payer_account_id: payer.accountId,
        beneficiary_lookup_id: lookupId,
        amount_minor: amount,
        currency: 'XAF',
      });
    // 500 000 + fictional fee 5 000 + tax 500 = 505 500 > 500 000: refused before any PIN.
    const refused = await ask('500000').expect(422);
    expect(refused.body.error.details).toMatchObject({ limit: 'PER_OPERATION' });
    // 494 500 + 4 945 + 494 = 499 939: accepted.
    const ok = await ask('494500').expect(201);
    expect(ok.body.total_debit_minor).toBe('499939');
  });

  it('one order per quote', async () => {
    const { payer, q } = await prepared();
    const res = await http()
      .post('/v1/payment-orders')
      .set(bearer(payer.accessToken))
      .set(idem())
      .send({ quote_id: q.quote_id })
      .expect(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('cancel before authorization; a cancelled order cannot be paid', async () => {
    const { payer, orderId } = await prepared();
    const body = await proofs(http, payer, orderId);
    const res = await http()
      .post(`/v1/payment-orders/${orderId}/cancel`)
      .set(bearer(payer.accessToken))
      .set(idem())
      .expect(200);
    expect(res.body.status).toBe('CANCELLED');
    await authorize(http, payer, orderId, body).expect(409);
    // A completed order cannot be cancelled.
    const done = await pay(http, payer, (await funded()).payee, '1000');
    await http()
      .post(`/v1/payment-orders/${done.orderId}/cancel`)
      .set(bearer(payer.accessToken))
      .set(idem())
      .expect(409);
  });

  it('state transitions are enforced by the database', async () => {
    const { orderId } = await prepared();
    await expect(
      ctx.owner.query("UPDATE app.payment_orders SET status = 'PROCESSING' WHERE id = $1", [
        orderId,
      ]),
    ).rejects.toThrow(/INVALID_STATUS_TRANSITION/);
    await expect(
      ctx.owner.query('UPDATE app.payment_orders SET principal_minor = 1 WHERE id = $1', [orderId]),
    ).rejects.toThrow(/ORDER_IMMUTABLE/);
  });

  it('history: newest first, cursor pagination, receipt not final before completion', async () => {
    const { payer, payee } = await funded();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const q = await quote(http, payer, payee, String(1000 + i));
      ids.push(await order(http, payer, q.quote_id));
    }
    const page1 = await http()
      .get('/v1/payment-orders?limit=2')
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(page1.body.orders.map((o: { order_id: string }) => o.order_id)).toEqual([
      ids[2],
      ids[1],
    ]);
    const page2 = await http()
      .get(`/v1/payment-orders?limit=2&cursor=${page1.body.next_cursor}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(page2.body.orders.map((o: { order_id: string }) => o.order_id)).toEqual([ids[0]]);
    expect(page2.body.next_cursor).toBeNull();
    const receipt = await http()
      .get(`/v1/payment-orders/${ids[0]}/receipt`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(receipt.body).toMatchObject({
      receipt_type: 'NOT_FINAL',
      notice_key: 'receipt.not_final_not_a_proof_of_payment',
    });
  });
});

describe('idempotency', () => {
  it('same key and body replays the response; same key with another body is a conflict', async () => {
    const { payer, payee } = await funded();
    const lookupId = await lookup(http, payer, payee);
    const key = idem();
    const body = {
      payer_account_id: payer.accountId,
      beneficiary_lookup_id: lookupId,
      amount_minor: '1000',
      currency: 'XAF',
    };
    const a = await http()
      .post('/v1/payment-quotes')
      .set(bearer(payer.accessToken))
      .set(key)
      .send(body)
      .expect(201);
    const b = await http()
      .post('/v1/payment-quotes')
      .set(bearer(payer.accessToken))
      .set(key)
      .send(body)
      .expect(201);
    expect(b.body).toEqual(a.body);
    const c = await http()
      .post('/v1/payment-quotes')
      .set(bearer(payer.accessToken))
      .set(key)
      .send({ ...body, amount_minor: '1001' })
      .expect(409);
    expect(c.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('the header is required on every financial create', async () => {
    const { payer, q, orderId } = await prepared();
    for (const [path, body] of [
      ['/v1/payment-quotes', {}],
      ['/v1/payment-orders', { quote_id: q.quote_id }],
      [`/v1/payment-orders/${orderId}/authorizations`, {}],
      [`/v1/payment-orders/${orderId}/cancel`, {}],
    ] as const) {
      const res = await http().post(path).set(bearer(payer.accessToken)).send(body);
      expect(res.status, path).toBe(400);
    }
    const missing = await http()
      .post('/v1/payment-orders')
      .set(bearer(payer.accessToken))
      .send({ quote_id: q.quote_id })
      .expect(400);
    expect(missing.body.error.details.fields).toEqual(['Idempotency-Key']);
  });

  it('keys are per user: another user reusing a key does not see the first response', async () => {
    const one = await prepared();
    const two = await prepared();
    const key = idem();
    await http()
      .post(`/v1/payment-orders/${one.orderId}/cancel`)
      .set(bearer(one.payer.accessToken))
      .set(key)
      .expect(200);
    const other = await http()
      .post(`/v1/payment-orders/${one.orderId}/cancel`)
      .set(bearer(two.payer.accessToken))
      .set(key)
      .expect(404);
    expect(other.body.error.code).toBe('NOT_FOUND');
  });
});

describe('permissions and beneficiaries', () => {
  it("another user's order looks exactly like a missing one", async () => {
    const { orderId } = await prepared();
    const stranger = await signUpActive(http);
    const auth = bearer(stranger.accessToken);
    await http().get(`/v1/payment-orders/${orderId}`).set(auth).expect(404);
    await http().get(`/v1/payment-orders/${orderId}/receipt`).set(auth).expect(404);
    await http().post(`/v1/payment-orders/${orderId}/cancel`).set(auth).set(idem()).expect(404);
    await http()
      .post('/v1/security/pin/verify-transaction')
      .set(auth)
      .send({ order_id: orderId, pin: '483920' })
      .expect(404);
    const list = await http().get('/v1/payment-orders').set(auth).expect(200);
    expect(list.body.orders).toEqual([]);
  });

  it("a payer cannot quote from someone else's account", async () => {
    const { payer, payee } = await funded();
    const lookupId = await lookup(http, payee, payer);
    await http()
      .post('/v1/payment-quotes')
      .set(bearer(payee.accessToken))
      .set(idem())
      .send({
        payer_account_id: payer.accountId,
        beneficiary_lookup_id: lookupId,
        amount_minor: '1000',
        currency: 'XAF',
      })
      .expect(404);
  });

  it('lookup shows a verified short name and a masked number, never why a number is unusable', async () => {
    const { payer, payee } = await funded();
    const ok = await http()
      .post('/v1/beneficiary-lookups')
      .set(bearer(payer.accessToken))
      .send({ account_number: payee.accountNumber })
      .expect(201);
    expect(ok.body.display_name).toBe('Test U.');
    expect(ok.body.account_number_masked).toBe(
      `${payee.accountNumber!.slice(0, 4)} •••• ${payee.accountNumber!.slice(-4)}`,
    );
    expect(JSON.stringify(ok.body)).not.toContain(payee.accountNumber!.slice(4, 12));

    // Suspended account and unknown number: same answer.
    await ctx.owner.query("UPDATE app.payment_accounts SET status = 'SUSPENDED' WHERE id = $1", [
      payee.accountId,
    ]);
    const suspended = await http()
      .post('/v1/beneficiary-lookups')
      .set(bearer(payer.accessToken))
      .send({ account_number: payee.accountNumber })
      .expect(422);
    const unknown = await http()
      .post('/v1/beneficiary-lookups')
      .set(bearer(payer.accessToken))
      .send({ account_number: validButUnknownNumber() })
      .expect(422);
    expect(suspended.body.error.code).toBe('BENEFICIARY_UNAVAILABLE');
    expect(unknown.body.error.code).toBe('BENEFICIARY_UNAVAILABLE');
    expect(suspended.body.error.message).toBe(unknown.body.error.message);
    await http()
      .post('/v1/beneficiary-lookups')
      .set(bearer(payer.accessToken))
      .send({ account_number: 'APCM1234' })
      .expect(400);
  });

  it('cannot pay oneself', async () => {
    const { payer } = await funded();
    const self = await lookup(http, payer, payer);
    const res = await http()
      .post('/v1/payment-quotes')
      .set(bearer(payer.accessToken))
      .set(idem())
      .send({
        payer_account_id: payer.accountId,
        beneficiary_lookup_id: self,
        amount_minor: '1000',
        currency: 'XAF',
      })
      .expect(422);
    expect(res.body.error.code).toBe('BENEFICIARY_UNAVAILABLE');
  });

  it('lookups are rate limited per user', async () => {
    const { payer, payee } = await funded();
    await ctx.owner.query(
      `INSERT INTO app.beneficiary_lookups (requester_user_id, expires_at)
       SELECT user_id, now() FROM app.payment_accounts, generate_series(1, 30) WHERE id = $1`,
      [payer.accountId],
    );
    const res = await http()
      .post('/v1/beneficiary-lookups')
      .set(bearer(payer.accessToken))
      .send({ account_number: payee.accountNumber })
      .expect(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });
});

describe('risk decisions', () => {
  it('nearly emptying the account needs a fresh passkey login (step-up), then succeeds', async () => {
    const { payer, payee } = await funded(100_000n);
    // The signup session is "recent"; make it old so the step-up is not already satisfied.
    await ctx.owner.query(
      `UPDATE app.sessions SET authenticated_at = now() - interval '1 hour'
        WHERE user_id = (SELECT user_id FROM app.payment_accounts WHERE id = $1)`,
      [payer.accountId],
    );
    const q = await quote(http, payer, payee, '95000');
    const orderId = await order(http, payer, q.quote_id);
    const res = await authorize(http, payer, orderId, await proofs(http, payer, orderId)).expect(
      403,
    );
    expect(res.body.error).toMatchObject({
      code: 'ADDITIONAL_VERIFICATION_REQUIRED',
      details: { required: 'RECENT_PASSKEY_LOGIN' },
    });
    expect(JSON.stringify(res.body)).not.toContain('NEAR_DRAIN'); // reasons stay internal
    expect((await balanceOf(http, payer)).posted).toBe(100_000n);

    const fresh = await login(http, payer.authenticator);
    payer.accessToken = fresh.body.access_token as string;
    const ok = await authorize(http, payer, orderId, await proofs(http, payer, orderId)).expect(
      201,
    );
    expect(ok.body.status).toBe('COMPLETED');
  });

  it('a large payment right after adding a device goes to review with the funds held; cancel releases them', async () => {
    const { payer, payee } = await funded(200_000n);
    await ctx.owner.query(
      `INSERT INTO app.device_credentials (user_id, credential_id, public_key)
       SELECT user_id, 'second-device-' || gen_random_uuid(), '\\x00' FROM app.payment_accounts WHERE id = $1`,
      [payer.accountId],
    );
    const q = await quote(http, payer, payee, '60000');
    const orderId = await order(http, payer, q.quote_id);
    const res = await authorize(http, payer, orderId, await proofs(http, payer, orderId)).expect(
      202,
    );
    expect(res.body.status).toBe('AWAITING_REVIEW');
    const held = await balanceOf(http, payer);
    expect(held.held).toBe(BigInt(q.total_debit_minor));
    expect(held.posted).toBe(200_000n);
    expect((await balanceOf(http, payee)).posted).toBe(0n);

    await http()
      .post(`/v1/payment-orders/${orderId}/cancel`)
      .set(bearer(payer.accessToken))
      .set(idem())
      .expect(200);
    expect((await balanceOf(http, payer)).held).toBe(0n);
  });

  it('a restricted payer account is refused at authorization and the order fails', async () => {
    const { payer, orderId } = await prepared();
    const body = await proofs(http, payer, orderId);
    await ctx.owner.query("UPDATE app.payment_accounts SET status = 'RESTRICTED' WHERE id = $1", [
      payer.accountId,
    ]);
    const res = await authorize(http, payer, orderId, body).expect(422);
    expect(res.body.error.code).toBe('ACCOUNT_RESTRICTED');
    const decision = await ctx.owner.query(
      'SELECT outcome, policy_version FROM app.risk_decisions WHERE order_id = $1',
      [orderId],
    );
    expect(decision.rows).toEqual([{ outcome: 'DENY', policy_version: 'risk-placeholder-v1' }]);
  });
});

/** A well-formed AP number (valid check digits) that no account uses. */
function validButUnknownNumber(): string {
  const body = `APCM${'0'.repeat(14)}`;
  return `${body}${checkDigits(body)}`;
}

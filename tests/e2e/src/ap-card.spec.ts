import { afterEach, describe, expect, it } from 'vitest';
import { generateAccountNumber } from '../../../services/api/src/accounts/account-number.js';
import { createOrg, grant, linkBusiness } from './business-harness.js';
import { bearer, signUpActive, useApi } from './harness.js';
import { payLookup, quoteFor } from './invoices-harness.js';
import { authorize, balanceOf, fund, order, pay, proofs } from './payments-harness.js';

/**
 * The AP card (guide "Intégrer la carte AP" v1.1, ADR-0018): T01, T02, T04, T06, T12, T18, T37,
 * T38 and the server flags. Money effects are checked in the ledger, not only in the answers.
 */
const { ctx, http } = useApi();

async function setFlag(key: string, enabled: boolean) {
  await ctx.owner.query('UPDATE app.feature_flags SET enabled = $2 WHERE key = $1', [key, enabled]);
}

async function shop(name = 'Boutique Carte SARL') {
  const owner = await linkBusiness(http, await signUpActive(http));
  const org = await createOrg(http, owner, name);
  return { owner, org };
}

function lookupCode(token: string, code: string) {
  return http().post('/v1/beneficiary-lookups').set(bearer(token)).send({ account_number: code });
}

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

afterEach(async () => {
  await setFlag('quick_pay_enabled', true);
});

describe('AP card', () => {
  it('shows the server-assigned AP code of the person and of their shop, stable across reads (T37)', async () => {
    const { owner, org } = await shop();
    const first = await http().get('/v1/ap-card').set(bearer(owner.accessToken)).expect(200);
    // payment_requests and proximity are toggled by their own spec files, which may run at the
    // same time.
    expect(first.body.channels).toEqual({
      quick_pay: true,
      payment_requests: expect.any(Boolean),
      qr_receive: true,
      proximity: expect.any(Boolean),
      proximity_ble: false,
      nfc: false,
    });
    expect(first.body.receive_accounts).toEqual([
      expect.objectContaining({
        kind: 'PERSONAL',
        account_id: owner.accountId,
        ap_code: owner.accountNumber,
        can_receive: true,
        status: 'ACTIVE',
      }),
      expect.objectContaining({
        kind: 'BUSINESS',
        account_id: org.account.account_id,
        ap_code: org.account.account_number,
        display_name: 'Boutique Carte SARL',
        organization_id: org.organization_id,
        role: 'OWNER',
        can_receive: true,
      }),
    ]);
    // No balance or history on the card.
    expect(JSON.stringify(first.body)).not.toMatch(/balance|available|posted|_minor/);

    // Reopening the card (or a new session after recovery) creates nothing for this person or
    // their shop. Counted for them only: other spec files open accounts at the same time.
    const counts = async () =>
      (
        await ctx.owner.query<{ accounts: number; numbers: number }>(
          `WITH mine AS (
             SELECT id FROM app.payment_accounts
              WHERE organization_id = $2
                 OR user_id = (SELECT user_id FROM app.payment_accounts WHERE id = $1))
           SELECT (SELECT count(*)::int FROM mine) AS accounts,
                  (SELECT count(*)::int FROM app.account_numbers
                    WHERE payment_account_id IN (SELECT id FROM mine)) AS numbers`,
          [owner.accountId, org.organization_id],
        )
      ).rows[0]!;
    const before = await counts();
    const again = await http().get('/v1/ap-card').set(bearer(owner.accessToken)).expect(200);
    expect(again.body).toEqual(first.body);
    expect(await counts()).toEqual(before);
  });

  it('shows the shop code to a cashier, never to a payroll role, and never to strangers', async () => {
    const { owner, org } = await shop('Boutique Equipe SARL');
    const cashier = await signUpActive(http);
    const locationRes = await http()
      .post(`/v1/organizations/${org.organization_id}/locations`)
      .set(bearer(owner.businessToken))
      .send({ name: 'Akwa', address: 'Rue 1', city: 'Douala', services: ['SALES'] })
      .expect(201);
    await grant(http, owner, org.organization_id, cashier, 'CASHIER', locationRes.body.location_id);
    const preparer = await signUpActive(http);
    await grant(http, owner, org.organization_id, preparer, 'PAYROLL_PREPARER');
    const stranger = await signUpActive(http);

    const kinds = async (token: string) =>
      (await http().get('/v1/ap-card').set(bearer(token)).expect(200)).body.receive_accounts.map(
        (a: { kind: string; ap_code: string }) => [a.kind, a.ap_code],
      );
    expect(await kinds(cashier.accessToken)).toEqual([
      ['PERSONAL', cashier.accountNumber],
      ['BUSINESS', org.account.account_number],
    ]);
    expect(await kinds(preparer.accessToken)).toEqual([['PERSONAL', preparer.accountNumber]]);
    expect(await kinds(stranger.accessToken)).toEqual([['PERSONAL', stranger.accountNumber]]);
  });

  it('gives each shop its own code, once, even when the creation is sent twice at once (T38)', async () => {
    const owner = await linkBusiness(http, await signUpActive(http));
    const key = { 'Idempotency-Key': crypto.randomUUID() };
    const body = {
      legal_name: 'Boutique Double SARL',
      registration_number: `RC/DLA/2026/B/${Date.now()}`,
      country: 'CM',
      address: 'Rue de la Joie, Akwa, Douala',
    };
    const results = await Promise.all(
      [1, 2].map(() =>
        http().post('/v1/organizations').set(bearer(owner.businessToken)).set(key).send(body),
      ),
    );
    const created = results.filter((r) => r.status === 201);
    expect(created.length).toBeGreaterThanOrEqual(1);
    const ids = new Set(created.map((r) => r.body.organization_id as string));
    expect(ids.size).toBe(1);
    const { rows } = await ctx.owner.query<{ n: number; numbers: number }>(
      `SELECT count(DISTINCT o.id)::int AS n, count(an.account_number)::int AS numbers
         FROM app.organizations o
         JOIN app.payment_accounts pa ON pa.organization_id = o.id
         JOIN app.account_numbers an ON an.payment_account_id = pa.id
        WHERE o.legal_name = 'Boutique Double SARL' AND o.registration_number = $1`,
      [body.registration_number],
    );
    expect(rows[0]).toEqual({ n: 1, numbers: 1 });

    const other = await createOrg(http, owner, 'Boutique Autre SARL');
    expect(other.account.account_number).not.toBe(created[0]!.body.account.account_number);
  });

  it('pays a shop by its AP code without proximity: verified name, quote, PIN, one order (T01, T02, T12)', async () => {
    const { owner, org } = await shop('Boutique Démo SARL');
    const payer = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 10_000n);

    const found = await lookupCode(payer.accessToken, org.account.account_number).expect(201);
    // Minimal identity: no balance, no history, no private file, no right to debit (T02).
    expect(Object.keys(found.body).sort()).toEqual(
      [
        'account_kind',
        'account_number_masked',
        'beneficiary_lookup_id',
        'currency',
        'display_name',
        'expires_at',
        'merchant',
      ].sort(),
    );
    expect(found.body).toMatchObject({
      display_name: 'Boutique Démo SARL',
      account_kind: 'BUSINESS',
      merchant: true,
      currency: 'XAF',
    });

    const paid = await payLookup(http, payer, found.body.beneficiary_lookup_id as string, '500');
    expect(paid.quote.operation_type).toBe('MERCHANT_PAYMENT');
    expect(paid.res.status).toBe(201);
    expect(paid.res.body.status).toBe('COMPLETED');
    const total = BigInt(paid.quote.total_debit_minor);
    expect(total).toBe(500n + BigInt(paid.quote.fee_minor) + BigInt(paid.quote.tax_total_minor));
    expect((await balanceOf(http, payer)).available).toBe(10_000n - total);

    const shopBalance = await http()
      .get(`/v1/organizations/${org.organization_id}/balance`)
      .set(bearer(owner.businessToken))
      .expect(200);
    expect(shopBalance.body.available_minor).toBe('500');
    const collections = await http()
      .get(`/v1/organizations/${org.organization_id}/collections`)
      .set(bearer(owner.businessToken))
      .expect(200);
    expect(collections.body.collections).toEqual([
      expect.objectContaining({ payment_reference: paid.orderId, amount_minor: '500' }),
    ]);
    const orders = await ctx.owner.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM app.payment_orders WHERE payer_account_id = $1',
      [payer.accountId],
    );
    expect(orders.rows[0]!.n).toBe(1);
    await verifyLedger();
  });

  it('still pays a person by their AP code as a transfer, with the recipient phone untouched (T01, T03)', async () => {
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 10_000n);
    const found = await lookupCode(payer.accessToken, payee.accountNumber!).expect(201);
    expect(found.body).toMatchObject({ account_kind: 'PERSONAL', merchant: false });
    const { res } = await pay(http, payer, payee, '500');
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'COMPLETED', operation_type: 'INTERNAL_TRANSFER' });
    // The payee never entered anything; the credit is on the server.
    expect((await balanceOf(http, payee)).available).toBe(500n);
    await verifyLedger();
  });

  it('answers the same way for an unknown, a restricted or a closed-card code (T04, T06)', async () => {
    const { org } = await shop('Boutique Fermee SARL');
    const payer = await signUpActive(http);
    const restricted = await signUpActive(http);
    await ctx.owner.query("UPDATE app.payment_accounts SET status = 'RESTRICTED' WHERE id = $1", [
      restricted.accountId,
    ]);
    const typo = await lookupCode(payer.accessToken, 'APCM00000000000000000');
    expect(typo.status).toBe(400);
    const unknown = await lookupCode(payer.accessToken, generateAccountNumber('CM')).expect(422);
    const r = await lookupCode(payer.accessToken, restricted.accountNumber!).expect(422);
    expect(r.body.error.code).toBe('BENEFICIARY_UNAVAILABLE');
    const sameAnswer = (e: { code: string; message: string }) => [e.code, e.message];
    expect(sameAnswer(unknown.body.error)).toEqual(sameAnswer(r.body.error));

    // The card closed: a shop code no longer resolves, a person's still does.
    await setFlag('quick_pay_enabled', false);
    const closed = await lookupCode(payer.accessToken, org.account.account_number).expect(422);
    expect(sameAnswer(closed.body.error)).toEqual(sameAnswer(r.body.error));
    const person = await signUpActive(http);
    await lookupCode(payer.accessToken, person.accountNumber!).expect(201);
    const card = await http().get('/v1/ap-card').set(bearer(payer.accessToken)).expect(403);
    expect(card.body.error.details).toMatchObject({ reason: 'FEATURE_DISABLED' });
  });

  it('refuses a quote when the card closes or the shop is suspended after the lookup', async () => {
    const { org } = await shop('Boutique Suspendue SARL');
    const payer = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 10_000n);
    const a = await lookupCode(payer.accessToken, org.account.account_number).expect(201);
    const b = await lookupCode(payer.accessToken, org.account.account_number).expect(201);

    await setFlag('quick_pay_enabled', false);
    const q1 = await quoteFor(http, payer, a.body.beneficiary_lookup_id as string, '500');
    expect(q1.status).toBe(422);
    expect(q1.body.error.code).toBe('BENEFICIARY_UNAVAILABLE');
    await setFlag('quick_pay_enabled', true);

    await ctx.owner.query("UPDATE app.organizations SET status = 'SUSPENDED' WHERE id = $1", [
      org.organization_id,
    ]);
    const q2 = await quoteFor(http, payer, b.body.beneficiary_lookup_id as string, '500');
    expect(q2.status).toBe(422);
    expect((await balanceOf(http, payer)).available).toBe(10_000n);
  });

  it('with 1 000 XAF, two concurrent shop payments by code: one succeeds, no overdraft (T18)', async () => {
    const { org } = await shop('Boutique Course SARL');
    const payer = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 1_000n);
    const prepared = [];
    for (let i = 0; i < 2; i++) {
      const found = await lookupCode(payer.accessToken, org.account.account_number).expect(201);
      const q = await quoteFor(http, payer, found.body.beneficiary_lookup_id as string, '500');
      expect(q.status).toBe(201);
      const total = BigInt(q.body.total_debit_minor as string);
      expect(total * 2n).toBeGreaterThan(1_000n);
      const orderId = await order(http, payer, q.body.quote_id as string);
      prepared.push({ orderId, total, body: await proofs(http, payer, orderId) });
    }
    const results = await Promise.all(
      prepared.map((p) => authorize(http, payer, p.orderId, p.body)),
    );
    const ok = results.filter((r) => r.status === 201);
    expect(ok).toHaveLength(1);
    expect(results.find((r) => r.status !== 201)!.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect((await balanceOf(http, payer)).available).toBe(1_000n - prepared[0]!.total);
    await verifyLedger();
  });

  it('renames a favorite of its owner only', async () => {
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    const found = await lookupCode(payer.accessToken, payee.accountNumber!).expect(201);
    const fav = await http()
      .post('/v1/favorites')
      .set(bearer(payer.accessToken))
      .send({ beneficiary_lookup_id: found.body.beneficiary_lookup_id })
      .expect(201);
    const id = fav.body.favorite_id as string;
    const renamed = await http()
      .patch(`/v1/favorites/${id}`)
      .set(bearer(payer.accessToken))
      .send({ nickname: 'Tantine' })
      .expect(200);
    expect(renamed.body).toMatchObject({
      favorite_id: id,
      nickname: 'Tantine',
      account_number: payee.accountNumber,
    });
    const other = await signUpActive(http);
    await http()
      .patch(`/v1/favorites/${id}`)
      .set(bearer(other.accessToken))
      .send({ nickname: 'Pirate' })
      .expect(404);
    await http()
      .patch(`/v1/favorites/${id}`)
      .set(bearer(payer.accessToken))
      .send({ nickname: null })
      .expect(200);
    await http()
      .patch(`/v1/favorites/${id}`)
      .set(bearer(payer.accessToken))
      .send({ nickname: 'x'.repeat(41) })
      .expect(400);
  });
});

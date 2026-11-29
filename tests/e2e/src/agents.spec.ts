import { describe, expect, it } from 'vitest';
import {
  agentShop,
  bankSettles,
  createPoint,
  deposit,
  depositProofs,
  depositQuote,
  floatOf,
  fundFloat,
  linkAgent,
  openTill,
  postDeposit,
  requestLiquidity,
  verifyDepositPin,
} from './agents-harness.js';
import { grant, linkBusiness } from './business-harness.js';
import { bearer, GOOD_PIN, LINK_KEY, signUpActive, useApi } from './harness.js';
import { balanceOf, idem } from './payments-harness.js';

/** Phase 6 part 1 (ADR-0008): agents, liquidity, tills and cash deposits. */
const { ctx, http } = useApi();

async function cashierAt(shop: Awaited<ReturnType<typeof agentShop>>, pointId = shop.pointId) {
  const person = await signUpActive(http);
  await grant(http, shop.owner, shop.orgId, person, 'CASHIER', pointId);
  return linkAgent(http, person);
}

describe('agent sessions and points', () => {
  it('opens an AGENT session from the agent app only, and lists the points serving now', async () => {
    const shop = await agentShop(http);
    // An agent session opens agent routes only.
    await http().get('/v1/accounts').set(bearer(shop.owner.agentToken)).expect(403);
    await http().get('/v1/organizations').set(bearer(shop.owner.agentToken)).expect(200);
    // A customer session and a portal session cannot serve cash.
    const customer = await signUpActive(http);
    for (const token of [customer.accessToken, shop.owner.businessToken]) {
      await http()
        .post('/v1/agent-tills')
        .set(bearer(token))
        .send({ agent_point_id: shop.pointId, opening_count_minor: '0' })
        .expect(403);
    }

    const list = await http()
      .get('/v1/agent-points?city=douala')
      .set(bearer(customer.accessToken))
      .expect(200);
    expect(
      list.body.agent_points.find(
        (p: { agent_point_id: string }) => p.agent_point_id === shop.pointId,
      ),
    ).toMatchObject({
      agent_name: 'Agent Akwa SARL',
      name: 'Point Akwa',
      opening_hours: 'Lun-Sam 8h-19h',
      status: 'ACTIVE',
      services: ['CASH_DEPOSIT', 'CASH_WITHDRAWAL'],
      simulation: true,
    });
    const one = await http()
      .get(`/v1/agent-points/${shop.pointId}`)
      .set(bearer(customer.accessToken))
      .expect(200);
    expect(one.body.status).toBe('ACTIVE');
  });

  it('refuses cash services without an agent licence, and a device link from another app', async () => {
    const owner = await linkBusiness(http, await signUpActive(http));
    const org = await http()
      .post('/v1/organizations')
      .set(bearer(owner.businessToken))
      .set(idem())
      .send({
        legal_name: 'Pas Agent SARL',
        registration_number: `RC/DLA/2026/B/${Date.now()}`,
        country: 'CM',
        address: 'Rue de la Joie, Akwa, Douala',
      })
      .expect(201);
    const res = await http()
      .post(`/v1/organizations/${org.body.organization_id}/locations`)
      .set(bearer(owner.businessToken))
      .send({ name: 'Caisse', address: 'Akwa', city: 'Douala', services: ['CASH'] })
      .expect(422);
    expect(res.body.error.code).toBe('ACCOUNT_RESTRICTED');
    // A link made for the agent app cannot register the portal's passkey (origin mismatch).
    const link = await http()
      .post('/v1/auth/device-links')
      .set(bearer(owner.accessToken))
      .send({ audience: 'AGENT' })
      .expect(201);
    const token = (
      await http().post('/v1/auth/device-links/redeem').send({ code: link.body.code }).expect(200)
    ).body.link_token as string;
    const opts = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(token))
      .expect(200);
    await http()
      .post('/v1/auth/passkeys/register')
      .set(bearer(token))
      .send({
        challenge_id: opts.body.challenge_id,
        credential: owner.businessAuthenticator.attest(opts.body.options),
      })
      .expect(401);
  });
});

describe('liquidity (TC-C06)', () => {
  it('credits the float only on a verified settlement with the exact amount, once', async () => {
    const shop = await agentShop(http);
    const req = await requestLiquidity(http, shop.owner, shop.orgId, '300000');
    expect(req.status).toBe(201);
    expect(req.body).toMatchObject({
      status: 'AWAITING_SETTLEMENT',
      credited: false,
      requires_second_approver: false,
      bank_transfer: { simulation: true },
    });
    const ref = req.body.bank_transfer.transfer_reference as string;
    expect(ref).toMatch(/^LQ-[0-9A-Z]{10}$/);
    // Announced only: nothing is available.
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(0n);

    // A notice signed with another key, or unsigned, is refused.
    const forged = await bankSettles(http, ref, '300000', { key: LINK_KEY });
    expect(forged.status).toBe(401);
    await http()
      .post('/v1/simulated-bank/settlements')
      .send({
        settlement_reference: 'SIMBANK-x',
        transfer_reference: ref,
        currency: 'XAF',
        amount_minor: '300000',
      })
      .expect(401);
    // Another amount, an unknown reference: kept, never credited.
    expect((await bankSettles(http, ref, '299999')).body.outcome).toBe('MISMATCH');
    expect((await bankSettles(http, 'LQ-0000000000', '300000')).body.outcome).toBe('UNMATCHED');
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(0n);

    const ok = await bankSettles(http, ref, '300000', { settlementReference: 'SIMBANK-OK-1' });
    expect(ok.body).toMatchObject({ outcome: 'CREDITED', replayed: false, simulation: true });
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(300000n);
    // The bank resends its notice: answered as before, credited once.
    const again = await bankSettles(http, ref, '300000', { settlementReference: 'SIMBANK-OK-1' });
    expect(again.body).toMatchObject({ outcome: 'CREDITED', replayed: true });
    expect(
      (await bankSettles(http, ref, '1', { settlementReference: 'SIMBANK-OK-1' })).status,
    ).toBe(409);
    // A second notice for the same request does not credit it again.
    expect((await bankSettles(http, ref, '300000')).body.outcome).toBe('MISMATCH');
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(300000n);
    const seen = await http()
      .get(`/v1/liquidity-requests/${req.body.liquidity_request_id}`)
      .set(bearer(shop.owner.agentToken))
      .expect(200);
    expect(seen.body).toMatchObject({ status: 'SETTLED', credited: true });
  });

  it('above the threshold, a second owner or supervisor approves before any credit', async () => {
    const shop = await agentShop(http);
    const supervisor = await signUpActive(http);
    await grant(http, shop.owner, shop.orgId, supervisor, 'MANAGER');
    const sup = await linkAgent(http, supervisor);
    const cashier = await cashierAt(shop);
    expect((await requestLiquidity(http, cashier, shop.orgId, '1000')).status).toBe(403);

    const req = await requestLiquidity(http, shop.owner, shop.orgId, '2000000');
    expect(req.body).toMatchObject({ status: 'AWAITING_APPROVAL', requires_second_approver: true });
    const id = req.body.liquidity_request_id as string;
    const ref = req.body.bank_transfer.transfer_reference as string;
    // Money arriving before the approval is not credited.
    expect((await bankSettles(http, ref, '2000000')).body.outcome).toBe('MISMATCH');
    const own = await http()
      .post(`/v1/liquidity-requests/${id}/approvals`)
      .set(bearer(shop.owner.agentToken))
      .expect(403);
    expect(own.body.error.details).toMatchObject({ reason: 'SECOND_APPROVER_REQUIRED' });
    await http()
      .post(`/v1/liquidity-requests/${id}/approvals`)
      .set(bearer(cashier.agentToken))
      .expect(403);
    const approved = await http()
      .post(`/v1/liquidity-requests/${id}/approvals`)
      .set(bearer(sup.agentToken))
      .expect(201);
    expect(approved.body).toMatchObject({ status: 'AWAITING_SETTLEMENT', approved_by_me: true });
    expect((await bankSettles(http, ref, '2000000')).body.outcome).toBe('CREDITED');
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(2000000n);
  });
});

describe('cash deposits', () => {
  it('debits the float and credits the customer, without any customer PIN (TC-C07, example B)', async () => {
    const shop = await agentShop(http);
    const cashier = await cashierAt(shop);
    await fundFloat(http, shop.owner, shop.orgId, '100000');
    const customer = await signUpActive(http);
    const before = (await balanceOf(http, customer)).available;
    const tillId = await openTill(http, cashier, shop.pointId, '50000');

    const q = await depositQuote(http, cashier, tillId, customer, '20000');
    expect(q.status).toBe(201);
    expect(q.body).toMatchObject({
      principal_minor: '20000',
      fee_minor: '0',
      tax_total_minor: '0',
      cash_in_minor: '20000',
      recipient_credit_minor: '20000',
      // FICTIONAL 0.5 % commission, paid by the platform.
      commission_minor: '100',
      customer_pin_required: false,
      simulation: true,
      recipient: { display_name: 'Test U.' },
    });
    expect(q.body.recipient.account_number_masked).toMatch(/^AP.. •••• \d{4}$/);

    const done = await postDeposit(
      http,
      cashier,
      await depositProofs(http, cashier, q.body.cash_deposit_quote_id as string),
    );
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({
      kind: 'DEPOSIT',
      status: 'COMPLETED',
      cash_in_minor: '20000',
      commission_minor: '100',
      operated_by_me: true,
      agent: { agent_name: 'Agent Akwa SARL', point_name: 'Point Akwa' },
    });
    expect(done.body.receipt_number).toMatch(/^DP-[0-9A-Z]{10}$/);
    expect((await balanceOf(http, customer)).available).toBe(before + 20000n);
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(100000n - 20000n + 100n);

    // The customer sees the credit on its own phone, with the agent and the point.
    const activity = await http()
      .get(`/v1/accounts/${customer.accountId}/activity`)
      .set(bearer(customer.accessToken))
      .expect(200);
    expect(activity.body.items[0]).toMatchObject({
      kind: 'CASH_DEPOSIT',
      direction: 'IN',
      state: 'COMPLETED',
      amount_minor: '20000',
      cash_operation_id: done.body.cash_operation_id,
      counterparty: { display_name: 'Agent Akwa SARL — Point Akwa' },
    });
    const receipt = await http()
      .get(`/v1/cash-operations/${done.body.cash_operation_id}`)
      .set(bearer(customer.accessToken))
      .expect(200);
    expect(receipt.body).toMatchObject({ receipt_number: done.body.receipt_number });
    expect(receipt.body).not.toHaveProperty('commission_minor');
    // Someone else's receipt does not exist.
    const other = await signUpActive(http);
    await http()
      .get(`/v1/cash-operations/${done.body.cash_operation_id}`)
      .set(bearer(other.accessToken))
      .expect(404);

    // The till knows the cash it should hold.
    const till = await http()
      .get(`/v1/agent-tills/${tillId}`)
      .set(bearer(cashier.agentToken))
      .expect(200);
    expect(till.body).toMatchObject({
      expected_cash_minor: '70000',
      deposits: { count: 1, cash_in_minor: '20000' },
    });

    // The operator never sees the float; the PIN appears in no audit detail (TC-C10).
    const p = await http()
      .get(`/v1/organizations/${shop.orgId}/agent-profile`)
      .set(bearer(cashier.agentToken))
      .expect(200);
    expect(p.body.float).toBeNull();
    const leaked = await ctx.owner.query(
      `SELECT count(*)::int AS n FROM app.audit_events WHERE details::text LIKE '%' || $1 || '%'`,
      [GOOD_PIN],
    );
    expect(leaked.rows[0].n).toBe(0);
  });

  it('creates no credit without float (TC-C01)', async () => {
    const shop = await agentShop(http);
    const customer = await signUpActive(http);
    const tillId = await openTill(http, shop.owner, shop.pointId);
    const q = await depositQuote(http, shop.owner, tillId, customer, '5000');
    expect(q.status).toBe(422);
    expect(q.body.error).toMatchObject({
      code: 'INSUFFICIENT_FUNDS',
      details: { reason: 'AGENT_FLOAT' },
    });
    // With float, the quote passes; when the float is spent before posting, nothing is credited.
    await fundFloat(http, shop.owner, shop.orgId, '6000');
    const first = await depositQuote(http, shop.owner, tillId, customer, '5000');
    const second = await depositQuote(http, shop.owner, tillId, customer, '5000');
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const before = (await balanceOf(http, customer)).available;
    const a = await depositProofs(http, shop.owner, first.body.cash_deposit_quote_id as string);
    expect((await postDeposit(http, shop.owner, a)).status).toBe(201);
    const b = await depositProofs(http, shop.owner, second.body.cash_deposit_quote_id as string);
    const refused = await postDeposit(http, shop.owner, b);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({ reason: 'AGENT_FLOAT' });
    expect((await balanceOf(http, customer)).available).toBe(before + 5000n);
  });

  it('after a network loss, the same request gives the same deposit, never a second one (TC-C08)', async () => {
    const shop = await agentShop(http);
    await fundFloat(http, shop.owner, shop.orgId, '50000');
    const customer = await signUpActive(http);
    const before = (await balanceOf(http, customer)).available;
    const tillId = await openTill(http, shop.owner, shop.pointId);
    const q = await depositQuote(http, shop.owner, tillId, customer, '10000');
    const quoteId = q.body.cash_deposit_quote_id as string;
    const body = await depositProofs(http, shop.owner, quoteId);
    const key = idem();
    const first = await postDeposit(http, shop.owner, body, key);
    const again = await postDeposit(http, shop.owner, body, key);
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body.cash_operation_id).toBe(first.body.cash_operation_id);
    // A new key with the burnt proof, or a new PIN for the same quote: refused.
    expect((await postDeposit(http, shop.owner, body)).status).toBe(401);
    expect((await verifyDepositPin(http, shop.owner, quoteId)).status).toBe(409);
    expect((await balanceOf(http, customer)).available).toBe(before + 10000n);
    // The operator consults the same order.
    const seen = await http()
      .get(`/v1/cash-operations/${first.body.cash_operation_id}`)
      .set(bearer(shop.owner.agentToken))
      .expect(200);
    expect(seen.body.status).toBe('COMPLETED');
  });

  it("refuses a wrong PIN, a missing Idempotency-Key, another point and another operator's till", async () => {
    const shop = await agentShop(http);
    await fundFloat(http, shop.owner, shop.orgId, '50000');
    const otherPoint = await createPoint(http, shop.owner, shop.orgId, 'Point Bonapriso');
    const cashier = await cashierAt(shop);
    const customer = await signUpActive(http);
    // A cashier serves at its own point only.
    await http()
      .post('/v1/agent-tills')
      .set(bearer(cashier.agentToken))
      .send({ agent_point_id: otherPoint, opening_count_minor: '0' })
      .expect(404);
    const tillId = await openTill(http, cashier, shop.pointId);
    // One open till per operator.
    await http()
      .post('/v1/agent-tills')
      .set(bearer(cashier.agentToken))
      .send({ agent_point_id: shop.pointId, opening_count_minor: '0' })
      .expect(409);
    // Nobody else uses this till, not even the owner.
    expect((await depositQuote(http, shop.owner, tillId, customer, '1000')).status).toBe(404);
    await http()
      .post('/v1/cash-deposit-quotes')
      .set(bearer(cashier.agentToken))
      .send({ till_id: tillId, account_number: customer.accountNumber, amount_minor: '1000' })
      .expect(400);
    const q = await depositQuote(http, cashier, tillId, customer, '1000');
    const quoteId = q.body.cash_deposit_quote_id as string;
    const wrong = await verifyDepositPin(http, cashier, quoteId, '000001');
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.code).toBe('PIN_INVALID');
    // The passkey of another app cannot sign a deposit.
    const pinOk = await verifyDepositPin(http, cashier, quoteId);
    const portal = await linkBusiness(http, cashier);
    const forged = await postDeposit(http, cashier, {
      kind: 'DEPOSIT',
      cash_deposit_quote_id: quoteId,
      quote_hash: pinOk.body.quote_hash,
      challenge_id: pinOk.body.challenge_id,
      pin_verification_token: pinOk.body.pin_verification_token,
      device_assertion: portal.businessAuthenticator.assert(pinOk.body.options),
      cash_counted: true,
    });
    expect(forged.status).toBe(401);
    // Per-operation limit (PLACEHOLDER 500 000 XAF).
    const big = await depositQuote(http, cashier, tillId, customer, '500001');
    expect(big.status).toBe(422);
    expect(big.body.error).toMatchObject({
      code: 'LIMIT_EXCEEDED',
      details: { limit: 'AGENT_PER_OPERATION' },
    });
  });

  it('refuses new operations from a revoked agent phone (TC-F05) and a suspended point', async () => {
    const shop = await agentShop(http);
    await fundFloat(http, shop.owner, shop.orgId, '50000');
    const cashier = await cashierAt(shop);
    const customer = await signUpActive(http);
    const tillId = await openTill(http, cashier, shop.pointId);
    const devices = await http().get('/v1/devices').set(bearer(cashier.accessToken)).expect(200);
    const agentPhone = devices.body.devices[devices.body.devices.length - 1].id as string;
    await http().delete(`/v1/devices/${agentPhone}`).set(bearer(cashier.accessToken)).expect(204);
    expect((await depositQuote(http, cashier, tillId, customer, '1000')).status).toBe(401);

    // A suspended point answers AGENT_UNAVAILABLE before any financial step.
    const tillOwner = await openTill(http, shop.owner, shop.pointId);
    await ctx.owner.query(
      `UPDATE app.agent_points SET status = 'SUSPENDED' WHERE location_id = $1`,
      [shop.pointId],
    );
    const res = await depositQuote(http, shop.owner, tillOwner, customer, '1000');
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('AGENT_UNAVAILABLE');
    const point = await http()
      .get(`/v1/agent-points/${shop.pointId}`)
      .set(bearer(customer.accessToken))
      .expect(200);
    expect(point.body).toMatchObject({ status: 'SUSPENDED', services: [] });
  });
});

describe('till counts', () => {
  it('records the variance and has a second person review it; a closed till serves nothing', async () => {
    const shop = await agentShop(http);
    await fundFloat(http, shop.owner, shop.orgId, '50000');
    const cashier = await cashierAt(shop);
    const customer = await signUpActive(http);
    const tillId = await openTill(http, cashier, shop.pointId, '50000');
    expect((await deposit(http, cashier, tillId, customer, '20000')).status).toBe(201);

    const interim = await http()
      .post(`/v1/agent-tills/${tillId}/counts`)
      .set(bearer(cashier.agentToken))
      .send({ kind: 'INTERIM', counted_minor: '70000' })
      .expect(201);
    expect(interim.body).toMatchObject({
      expected_minor: '70000',
      variance_minor: '0',
      requires_review: false,
    });
    // Only the operator counts its till.
    await http()
      .post(`/v1/agent-tills/${tillId}/counts`)
      .set(bearer(shop.owner.agentToken))
      .send({ kind: 'INTERIM', counted_minor: '1' })
      .expect(404);
    const closing = await http()
      .post(`/v1/agent-tills/${tillId}/counts`)
      .set(bearer(cashier.agentToken))
      .send({ kind: 'CLOSING', counted_minor: '60000' })
      .expect(201);
    expect(closing.body).toMatchObject({ variance_minor: '-10000', requires_review: true });
    const countId = closing.body.count_id as string;
    await http()
      .post(`/v1/agent-till-counts/${countId}/reviews`)
      .set(bearer(cashier.agentToken))
      .send({ note: 'Je valide' })
      .expect(403);
    const reviewed = await http()
      .post(`/v1/agent-till-counts/${countId}/reviews`)
      .set(bearer(shop.owner.businessToken))
      .send({ note: 'Écart expliqué : monnaie rendue' })
      .expect(201);
    expect(reviewed.body).toMatchObject({ reviewed: true, counted_by_me: false });

    const till = await http()
      .get(`/v1/agent-tills/${tillId}`)
      .set(bearer(shop.owner.agentToken))
      .expect(200);
    expect(till.body).toMatchObject({ status: 'CLOSED', operated_by_me: false });
    expect(till.body.counts).toHaveLength(3);
    const late = await depositQuote(http, cashier, tillId, customer, '1000');
    expect(late.status).toBe(422);
    expect(late.body.error.code).toBe('AGENT_UNAVAILABLE');
  });

  it("lists the operator's own tills only, so the agent app finds its open till again", async () => {
    const shop = await agentShop(http);
    const cashier = await cashierAt(shop);
    const mine = (token: string, query = '') =>
      http().get(`/v1/agent-tills${query}`).set(bearer(token));
    expect((await mine(cashier.agentToken, '?status=OPEN').expect(200)).body).toEqual({
      tills: [],
    });
    const tillId = await openTill(http, cashier, shop.pointId, '1000');
    const open = await mine(cashier.agentToken, '?status=OPEN').expect(200);
    expect(open.body.tills).toHaveLength(1);
    expect(open.body.tills[0]).toMatchObject({
      till_id: tillId,
      agent_point_id: shop.pointId,
      status: 'OPEN',
      operated_by_me: true,
      expected_cash_minor: '1000',
    });
    // Another member of the agent does not see it in its own list; other apps cannot list.
    expect((await mine(shop.owner.agentToken).expect(200)).body.tills).toEqual([]);
    await mine(shop.owner.businessToken).expect(403);
    await mine(cashier.accessToken).expect(403);
    await mine(cashier.agentToken, '?status=MAYBE').expect(400);

    await http()
      .post(`/v1/agent-tills/${tillId}/counts`)
      .set(bearer(cashier.agentToken))
      .send({ kind: 'CLOSING', counted_minor: '1000' })
      .expect(201);
    expect((await mine(cashier.agentToken, '?status=OPEN').expect(200)).body.tills).toEqual([]);
    const closed = await mine(cashier.agentToken, '?status=CLOSED').expect(200);
    expect(closed.body.tills.map((t: { till_id: string }) => t.till_id)).toEqual([tillId]);
  });
});

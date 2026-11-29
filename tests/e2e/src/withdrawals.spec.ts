import { describe, expect, it } from 'vitest';
import {
  acceptWithdrawal,
  agentShop,
  confirmDelivery,
  createPoint,
  deposit,
  floatOf,
  fundFloat,
  linkAgent,
  openDispute,
  openTill,
  postWithdrawal,
  reserveWithdrawal,
  startDelivery,
  verifyWithdrawalPin,
  withdraw,
  withdrawalProofs,
  withdrawalQuote,
} from './agents-harness.js';
import { grant } from './business-harness.js';
import { bearer, signUpActive, type SignedUpUser, useApi } from './harness.js';
import { balanceOf, fund, idem } from './payments-harness.js';

/** Phase 6 part 2 (ADR-0009): cash withdrawals, uncertain delivery and disputes. */
const { ctx, http } = useApi();

async function cashierAt(shop: Awaited<ReturnType<typeof agentShop>>, pointId = shop.pointId) {
  const person = await signUpActive(http);
  await grant(http, shop.owner, shop.orgId, person, 'CASHIER', pointId);
  return linkAgent(http, person);
}

async function funded(amount = 100_000n): Promise<SignedUpUser> {
  const customer = await signUpActive(http);
  await fund(ctx.owner, customer.accountId!, amount);
  return customer;
}

/** Test-only: moves a time into the past (the guards forbid it to everyone, the owner included). */
async function backdate(sql: string, params: unknown[]) {
  const c = await ctx.owner.connect();
  try {
    await c.query("SET session_replication_role = 'replica'");
    await c.query(sql, params);
  } finally {
    await c.query("SET session_replication_role = 'origin'");
    c.release();
  }
}

const getOp = (token: string, id: string) =>
  http().get(`/v1/cash-operations/${id}`).set(bearer(token));

describe('cash withdrawals', () => {
  it('reserves with the customer PIN, then debits once after the delivery (TC-C10, example C)', async () => {
    const shop = await agentShop(http);
    const cashier = await cashierAt(shop);
    const tillId = await openTill(http, cashier, shop.pointId, '100000');
    const customer = await funded();
    const floatBefore = await floatOf(http, shop.owner, shop.orgId);

    const q = await withdrawalQuote(http, customer, shop.pointId, '20000');
    expect(q.status).toBe(201);
    // FICTIONAL 1 % fee and 10 % tax on it, paid by the customer.
    expect(q.body).toMatchObject({
      cash_out_minor: '20000',
      fee_minor: '200',
      tax_total_minor: '20',
      total_debit_minor: '20220',
      customer_pin_required: true,
      simulation: true,
    });
    // A wrong customer PIN is refused; the PIN is entered in the customer app, never at the agent.
    const wrong = await verifyWithdrawalPin(
      http,
      customer,
      q.body.cash_withdrawal_quote_id,
      '000001',
    );
    expect(wrong.body.error.code).toMatch(/PIN_INVALID|VALIDATION_FAILED/);

    const res = await postWithdrawal(
      http,
      customer,
      await withdrawalProofs(http, customer, q.body.cash_withdrawal_quote_id),
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      kind: 'WITHDRAWAL',
      status: 'FUNDS_RESERVED',
      funds_reserved: true,
      total_debit_minor: '20220',
    });
    expect(res.body.withdrawal_code).toMatch(/^\d{8}$/);
    expect(res.body.qr_payload).toBe(
      `aurelius-wd:v1:${res.body.cash_operation_id}:${res.body.withdrawal_code}`,
    );
    expect(res.body.receipt_number).toMatch(/^WD-[0-9A-Z]{10}$/);
    // Reserved, not debited.
    expect(await balanceOf(http, customer)).toEqual({
      posted: 100_000n,
      held: 20_220n,
      available: 79_780n,
    });
    // The code is never stored in clear.
    const stored = await ctx.owner.query<{ code_hash: string }>(
      'SELECT code_hash FROM app.cash_operations WHERE id = $1',
      [res.body.cash_operation_id],
    );
    expect(stored.rows[0]!.code_hash).not.toContain(res.body.withdrawal_code);

    const opId = res.body.cash_operation_id as string;
    const pending = await http()
      .get(`/v1/agent-points/${shop.pointId}/withdrawals`)
      .set(bearer(cashier.agentToken))
      .expect(200);
    expect(pending.body.withdrawals).toHaveLength(1);
    expect(pending.body.withdrawals[0]).toMatchObject({
      cash_operation_id: opId,
      cash_out_minor: '20000',
      customer: { display_name: 'Test U.' },
    });
    expect(JSON.stringify(pending.body)).not.toContain(res.body.withdrawal_code);

    const accepted = await acceptWithdrawal(http, cashier, opId, tillId, res.body.withdrawal_code);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      status: 'ACCEPTED',
      till_id: tillId,
      operated_by_me: true,
    });
    expect((await startDelivery(http, cashier, opId)).body.status).toBe('DELIVERY_IN_PROGRESS');
    const done = await confirmDelivery(http, cashier, opId);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: 'COMPLETED', commission_minor: '100' });
    // A resent confirmation replays: the float is credited once.
    expect((await confirmDelivery(http, cashier, opId)).body.status).toBe('COMPLETED');

    expect(await balanceOf(http, customer)).toEqual({
      posted: 79_780n,
      held: 0n,
      available: 79_780n,
    });
    // 20 000 of cash out, plus a FICTIONAL commission of 100.
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(floatBefore + 20_100n);
    const till = await http()
      .get(`/v1/agent-tills/${tillId}`)
      .set(bearer(cashier.agentToken))
      .expect(200);
    expect(till.body).toMatchObject({
      expected_cash_minor: '80000',
      withdrawals: { count: 1, cash_out_minor: '20000' },
    });

    const mine = await getOp(customer.accessToken, opId).expect(200);
    expect(mine.body).toMatchObject({ status: 'COMPLETED', funds_reserved: false, dispute: null });
    expect(mine.body).not.toHaveProperty('customer');
    const activity = await http()
      .get(`/v1/accounts/${customer.accountId}/activity`)
      .set(bearer(customer.accessToken))
      .expect(200);
    expect(activity.body.items[0]).toMatchObject({
      kind: 'CASH_WITHDRAWAL',
      direction: 'OUT',
      cash_operation_id: opId,
      order_id: null,
      amount_minor: '20220',
      counterparty: { display_name: 'Agent Akwa SARL — Point Akwa' },
    });
  });

  it('replays the same withdrawal after a network loss, without showing the code again (TC-C08)', async () => {
    const shop = await agentShop(http);
    const cashier = await cashierAt(shop);
    await openTill(http, cashier, shop.pointId);
    const customer = await funded();
    const q = await withdrawalQuote(http, customer, shop.pointId, '5000');
    const body = await withdrawalProofs(http, customer, q.body.cash_withdrawal_quote_id);
    const key = idem();
    const first = await postWithdrawal(http, customer, body, key);
    const again = await postWithdrawal(http, customer, body, key);
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body.cash_operation_id).toBe(first.body.cash_operation_id);
    expect(again.body.withdrawal_code).toBeNull();
    // The proofs are single-use: a new key cannot make a second withdrawal.
    expect((await postWithdrawal(http, customer, body)).status).toBe(401);
    expect((await balanceOf(http, customer)).held).toBe(5_050n + 5n);
  });

  it('refuses a replayed, expired or foreign code, and cancels after 5 wrong codes (TC-C03)', async () => {
    const shop = await agentShop(http);
    const cashier = await cashierAt(shop);
    const tillId = await openTill(http, cashier, shop.pointId);
    const customer = await funded();

    // Another agent's operator, at its own till, cannot accept it.
    const other = await agentShop(http, 'Agent Bonaberi');
    const otherTill = await openTill(http, other.owner, other.pointId);
    const a = await reserveWithdrawal(http, customer, shop.pointId, '10000');
    expect(
      (await acceptWithdrawal(http, other.owner, a.operationId, otherTill, a.code)).status,
    ).toBe(404);
    // A cashier of another point of the same agent neither.
    const point2 = await createPoint(http, shop.owner, shop.orgId, 'Point Deido');
    const cashier2 = await cashierAt(shop, point2);
    const till2 = await openTill(http, cashier2, point2);
    expect((await acceptWithdrawal(http, cashier2, a.operationId, till2, a.code)).status).toBe(404);

    // Wrong codes are counted; the fifth cancels it and releases the funds.
    for (let left = 4; left >= 0; left--) {
      const res = await acceptWithdrawal(http, cashier, a.operationId, tillId, '00000000');
      expect(res.status).toBe(400);
      expect(res.body.error.details).toMatchObject({
        reason: 'WITHDRAWAL_CODE_INVALID',
        attempts_left: left,
      });
    }
    const cancelled = await getOp(customer.accessToken, a.operationId).expect(200);
    expect(cancelled.body).toMatchObject({
      status: 'CANCELLED',
      status_reason: 'CODE_ATTEMPTS',
      funds_reserved: false,
    });
    expect((await acceptWithdrawal(http, cashier, a.operationId, tillId, a.code)).status).toBe(409);
    expect((await balanceOf(http, customer)).held).toBe(0n);

    // A code used once is never used again.
    const b = await withdraw(http, customer, cashier, shop.pointId, tillId, '1000');
    const replay = await acceptWithdrawal(
      http,
      cashier,
      b.body.cash_operation_id,
      tillId,
      '12345678',
    );
    expect(replay.status).toBe(409);

    // An expired code releases the funds, without any credit to the agent.
    const c = await reserveWithdrawal(http, customer, shop.pointId, '3000');
    const floatBefore = await floatOf(http, shop.owner, shop.orgId);
    await backdate(
      "UPDATE app.cash_operations SET code_expires_at = now() - interval '1 second' WHERE id = $1",
      [c.operationId],
    );
    const expired = await acceptWithdrawal(http, cashier, c.operationId, tillId, c.code);
    expect(expired.status).toBe(422);
    expect(expired.body.error.code).toBe('QUOTE_EXPIRED');
    expect((await getOp(customer.accessToken, c.operationId).expect(200)).body.status).toBe(
      'EXPIRED',
    );
    expect((await balanceOf(http, customer)).held).toBe(0n);
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(floatBefore);
  });

  it('engages nothing when the till lacks cash or the point has no open till (TC-C02)', async () => {
    const shop = await agentShop(http);
    const customer = await funded();
    // No open till: the point cannot serve a withdrawal now, before any reservation.
    const none = await withdrawalQuote(http, customer, shop.pointId, '10000');
    expect(none.status).toBe(422);
    expect(none.body.error).toMatchObject({
      code: 'AGENT_UNAVAILABLE',
      details: { reason: 'NO_OPEN_TILL' },
    });

    const cashier = await cashierAt(shop);
    const tillId = await openTill(http, cashier, shop.pointId, '5000');
    const r = await reserveWithdrawal(http, customer, shop.pointId, '10000');
    const res = await acceptWithdrawal(http, cashier, r.operationId, tillId, r.code);
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({
      code: 'AGENT_UNAVAILABLE',
      details: { reason: 'AGENT_CASH' },
    });
    // Not engaged: still reserved, and the customer goes to another point.
    expect((await getOp(customer.accessToken, r.operationId).expect(200)).body.status).toBe(
      'FUNDS_RESERVED',
    );
    const cancel = await http()
      .post(`/v1/cash-operations/${r.operationId}/cancel`)
      .set(bearer(customer.accessToken))
      .expect(200);
    expect(cancel.body).toMatchObject({ status: 'CANCELLED', funds_reserved: false });
    expect(await balanceOf(http, customer)).toEqual({
      posted: 100_000n,
      held: 0n,
      available: 100_000n,
    });
  });

  it('after a cut during delivery: no refund, no second delivery, a case (TC-C04)', async () => {
    const shop = await agentShop(http);
    const cashier = await cashierAt(shop);
    const tillId = await openTill(http, cashier, shop.pointId, '100000');
    const customer = await funded();
    const floatBefore = await floatOf(http, shop.owner, shop.orgId);

    const a = await reserveWithdrawal(http, customer, shop.pointId, '15000');
    await acceptWithdrawal(http, cashier, a.operationId, tillId, a.code).expect(200);
    await startDelivery(http, cashier, a.operationId).expect(200);
    // The phone comes back: the same operation, still in progress, never a new delivery.
    expect((await startDelivery(http, cashier, a.operationId)).body.status).toBe(
      'DELIVERY_IN_PROGRESS',
    );
    // Nor can the customer cancel it, nor the till be closed.
    const cancel = await http()
      .post(`/v1/cash-operations/${a.operationId}/cancel`)
      .set(bearer(customer.accessToken));
    expect(cancel.status).toBe(409);
    expect(cancel.body.error.code).toBe('CASH_DELIVERY_UNCERTAIN');
    const close = await http()
      .post(`/v1/agent-tills/${tillId}/counts`)
      .set(bearer(cashier.agentToken))
      .send({ kind: 'CLOSING', counted_minor: '85000' });
    expect(close.status).toBe(409);
    expect(close.body.error.details).toMatchObject({ reason: 'WITHDRAWAL_IN_PROGRESS' });

    // The operator does not know if the cash went out: it reports it.
    const report = await openDispute(http, cashier.agentToken, {
      category: 'CASH_DELIVERY_UNCERTAIN',
      cash_operation_id: a.operationId,
      description: 'Network lost while handing the cash over',
    });
    expect(report.status).toBe(201);
    expect(report.body).toMatchObject({
      category: 'CASH_DELIVERY_UNCERTAIN',
      opened_via: 'AGENT',
      operation_status: 'DISPUTED',
      funds_reserved: true,
      automatic_refund: false,
      assigned_team: 'OPERATIONS',
    });
    const confirm = await confirmDelivery(http, cashier, a.operationId);
    expect(confirm.status).toBe(409);
    expect(confirm.body.error).toMatchObject({
      code: 'CASH_DELIVERY_UNCERTAIN',
      details: { status: 'DISPUTED', dispute_reference: report.body.reference },
    });
    // Status and case kept; the funds stay reserved, nothing credited to the agent.
    expect(await balanceOf(http, customer)).toMatchObject({
      posted: 100_000n,
      held: 15_150n + 15n,
    });
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(floatBefore);
    const seen = await getOp(customer.accessToken, a.operationId).expect(200);
    expect(seen.body).toMatchObject({
      status: 'DISPUTED',
      funds_reserved: true,
      dispute: { reference: report.body.reference },
    });

    // A delivery left in progress is flagged by the worker: DISPUTED with a SYSTEM case.
    const b = await reserveWithdrawal(http, customer, shop.pointId, '2000');
    await acceptWithdrawal(http, cashier, b.operationId, tillId, b.code).expect(200);
    await startDelivery(http, cashier, b.operationId).expect(200);
    await backdate(
      "UPDATE app.cash_operations SET delivery_started_at = now() - interval '2 hours' WHERE id = $1",
      [b.operationId],
    );
    const flagged = await ctx.owner.query<{ n: number }>(
      'SELECT app.flag_uncertain_cash_deliveries(1800) AS n',
    );
    expect(flagged.rows[0]!.n).toBeGreaterThanOrEqual(1);
    const late = await getOp(customer.accessToken, b.operationId).expect(200);
    expect(late.body).toMatchObject({ status: 'DISPUTED', status_reason: 'DELIVERY_TIMEOUT' });
    const sys = await http()
      .get(`/v1/disputes/${late.body.dispute.dispute_id}`)
      .set(bearer(customer.accessToken))
      .expect(200);
    expect(sys.body).toMatchObject({ opened_via: 'SYSTEM', category: 'CASH_DELIVERY_UNCERTAIN' });
    // The operator does not read a case it did not open.
    await http()
      .get(`/v1/disputes/${late.body.dispute.dispute_id}`)
      .set(bearer(cashier.agentToken))
      .expect(404);
  });

  it('never debits from an account number or a printed QR alone (TC-C09)', async () => {
    const shop = await agentShop(http);
    await openTill(http, shop.owner, shop.pointId);
    const customer = await funded();
    // The agent app cannot quote or confirm a withdrawal for a customer.
    await http()
      .post('/v1/cash-withdrawal-quotes')
      .set(bearer(shop.owner.agentToken))
      .set(idem())
      .send({ account_id: customer.accountId, agent_point_id: shop.pointId, amount_minor: '1000' })
      .expect(403);
    const forged = await http()
      .post('/v1/cash-operations')
      .set(bearer(shop.owner.agentToken))
      .set(idem())
      .send({
        kind: 'WITHDRAWAL',
        cash_withdrawal_quote_id: '00000000-0000-4000-8000-000000000000',
        quote_hash: '0'.repeat(64),
        challenge_id: '00000000-0000-4000-8000-000000000000',
        pin_verification_token: 'x',
        device_assertion: {
          id: 'x',
          rawId: 'x',
          type: 'public-key',
          response: { clientDataJSON: 'x', authenticatorData: 'x', signature: 'x' },
          clientExtensionResults: {},
        },
      });
    expect(forged.status).toBe(403);
    // The account number is not a withdrawal code.
    const pending = await reserveWithdrawal(http, customer, shop.pointId, '1000');
    const till = (
      await ctx.owner.query<{ id: string }>(
        `SELECT id FROM app.agent_tills WHERE location_id = $1 AND status = 'OPEN'`,
        [shop.pointId],
      )
    ).rows[0]!.id;
    await acceptWithdrawal(
      http,
      shop.owner,
      pending.operationId,
      till,
      customer.accountNumber!,
    ).expect(400);
    expect((await balanceOf(http, customer)).posted).toBe(100_000n);
  });

  it('a revoked agent phone serves nothing more; the open request is still handled (TC-F05)', async () => {
    const shop = await agentShop(http);
    const cashier = await cashierAt(shop);
    const tillId = await openTill(http, cashier, shop.pointId);
    const customer = await funded();
    const r = await reserveWithdrawal(http, customer, shop.pointId, '4000');
    await acceptWithdrawal(http, cashier, r.operationId, tillId, r.code).expect(200);
    const devices = await http().get('/v1/devices').set(bearer(cashier.accessToken)).expect(200);
    const agentPhone = devices.body.devices[devices.body.devices.length - 1].id as string;
    await http().delete(`/v1/devices/${agentPhone}`).set(bearer(cashier.accessToken)).expect(204);
    expect((await startDelivery(http, cashier, r.operationId)).status).toBe(401);
    // Not handed over: the customer cancels and gets the reservation back.
    await http()
      .post(`/v1/cash-operations/${r.operationId}/cancel`)
      .set(bearer(customer.accessToken))
      .expect(200);
    expect((await balanceOf(http, customer)).held).toBe(0n);
  });
});

describe('disputes', () => {
  it('a deposit not credited: a case with the point, time and amount, independent of the agent (TC-C05)', async () => {
    const shop = await agentShop(http);
    await fundFloat(http, shop.owner, shop.orgId, '50000');
    const tillId = await openTill(http, shop.owner, shop.pointId);
    const customer = await signUpActive(http);

    const missing = await openDispute(http, customer.accessToken, {
      category: 'DEPOSIT_NOT_CREDITED',
      description: 'I gave cash and nothing arrived',
    });
    expect(missing.status).toBe(400);

    const at = new Date(Date.now() - 3_600_000).toISOString();
    const res = await openDispute(http, customer.accessToken, {
      category: 'DEPOSIT_NOT_CREDITED',
      agent_point_id: shop.pointId,
      occurred_at: at,
      amount_minor: '15000',
      receipt_reference: 'dp-123abc',
      description: 'I gave 15 000 FCFA in cash, nothing was credited',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      category: 'DEPOSIT_NOT_CREDITED',
      status: 'OPEN',
      opened_via: 'CUSTOMER',
      agent_point_id: shop.pointId,
      occurred_at: at,
      currency: 'XAF',
      amount_minor: '15000',
      receipt_reference: 'DP-123ABC',
      assigned_team: 'OPERATIONS',
      automatic_refund: false,
    });
    expect(res.body.reference).toMatch(/^DS-[0-9A-Z]{10}$/);
    const id = res.body.dispute_id as string;

    // The agent concerned never reads the customer's case.
    await http().get(`/v1/disputes/${id}`).set(bearer(shop.owner.agentToken)).expect(404);
    const stranger = await signUpActive(http);
    await http().get(`/v1/disputes/${id}`).set(bearer(stranger.accessToken)).expect(404);

    const ev = await http()
      .post(`/v1/disputes/${id}/evidence`)
      .set(bearer(customer.accessToken))
      .send({ kind: 'NOTE', content: 'The operator wore a green shirt, around 10:00' })
      .expect(201);
    expect(ev.body.evidence).toHaveLength(1);
    // Evidence is kept: the app role can neither change nor delete it.
    await expect(
      ctx.owner.query('UPDATE app.dispute_evidence SET content = $2 WHERE dispute_id = $1', [
        id,
        'x',
      ]),
    ).rejects.toThrow(/append-only|APPEND_ONLY|immutable/i);

    // A credited deposit can also be contested, with its operation.
    const done = await deposit(http, shop.owner, tillId, customer, '2000');
    const wrongAmount = await openDispute(http, customer.accessToken, {
      category: 'INCORRECT_AMOUNT',
      cash_operation_id: done.body.cash_operation_id,
      description: 'I gave 3 000, not 2 000',
    });
    expect(wrongAmount.status).toBe(201);
    expect(wrongAmount.body).toMatchObject({
      receipt_reference: done.body.receipt_number,
      amount_minor: '2000',
      operation_status: 'COMPLETED',
    });
    // One open case per operation.
    const twice = await openDispute(http, customer.accessToken, {
      category: 'INCORRECT_AMOUNT',
      cash_operation_id: done.body.cash_operation_id,
      description: 'Same again',
    });
    expect(twice.status).toBe(409);
    // A customer cannot use the operator's category, nor open a case on someone else's operation.
    expect(
      (
        await openDispute(http, stranger.accessToken, {
          category: 'INCORRECT_AMOUNT',
          cash_operation_id: done.body.cash_operation_id,
          description: 'Not mine',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await openDispute(http, customer.accessToken, {
          category: 'CASH_DELIVERY_UNCERTAIN',
          cash_operation_id: done.body.cash_operation_id,
          description: 'Not allowed',
        })
      ).status,
    ).toBe(403);
  });

  it('cash not received after a declared delivery: DISPUTED, the money stays reserved', async () => {
    const shop = await agentShop(http);
    const cashier = await cashierAt(shop);
    const tillId = await openTill(http, cashier, shop.pointId, '100000');
    const customer = await funded();
    const r = await reserveWithdrawal(http, customer, shop.pointId, '8000');
    // Before the delivery, the customer cancels instead of disputing.
    const early = await openDispute(http, customer.accessToken, {
      category: 'CASH_NOT_RECEIVED',
      cash_operation_id: r.operationId,
      description: 'Too early',
    });
    expect(early.status).toBe(409);
    await acceptWithdrawal(http, cashier, r.operationId, tillId, r.code).expect(200);
    await startDelivery(http, cashier, r.operationId).expect(200);
    const res = await openDispute(http, customer.accessToken, {
      category: 'CASH_NOT_RECEIVED',
      cash_operation_id: r.operationId,
      description: 'The operator said the cash was handed over; I got nothing',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ operation_status: 'DISPUTED', funds_reserved: true });
    expect((await confirmDelivery(http, cashier, r.operationId)).status).toBe(409);
    expect((await balanceOf(http, customer)).held).toBe(8_080n + 8n);
  });
});

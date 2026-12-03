import { beforeAll, describe, expect, it } from 'vitest';
import { openDispute } from './agents-harness.js';
import { bearer, signUpActive, useApi } from './harness.js';
import { decide, opsRequest, seedStaff, type StaffUser } from './ops-harness.js';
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
} from './payments-harness.js';

/**
 * Emergency stop per circuit (spec ch. 22, ADR-0024), through the API. A stop is global, so this
 * file runs against a database of its own.
 */
const { ctx, http } = useApi({}, { ownDatabase: true });
let fraud: StaffUser;
let finance: StaffUser;
let finance2: StaffUser;
let support: StaffUser;

beforeAll(async () => {
  [fraud, finance, finance2, support] = await Promise.all([
    seedStaff(http, ctx.owner, ['FRAUD']),
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['SUPPORT']),
  ]);
});

const stop = (staff: StaffUser, circuit: string, reason = 'Incident en cours sur ce circuit') =>
  http().post(`/v1/ops/circuits/${circuit}/stop`).set(bearer(staff.accessToken)).send({ reason });

async function circuit(staff: StaffUser, name: string) {
  const res = await http().get('/v1/ops/circuits').set(bearer(staff.accessToken)).expect(200);
  return (
    res.body.circuits as {
      circuit: string;
      stopped: boolean;
      pending_reopen_request_id: string | null;
    }[]
  ).find((c) => c.circuit === name)!;
}

async function reopen(name: string) {
  const req = await opsRequest(http, finance, {
    kind: 'CIRCUIT_REOPEN',
    reason: 'Cause corrigée et vérifiée',
    circuit: name,
  }).expect(201);
  await decide(http, fraud, req.body.request_id).expect(201);
}

async function payers() {
  const payer = await signUpActive(http);
  const payee = await signUpActive(http);
  await fund(ctx.owner, payer.accountId!, 100_000n);
  return { payer, payee };
}

describe('emergency stop', () => {
  it('one authorized person stops new debits; consultation, engaged orders and claims go on', async () => {
    const { payer, payee } = await payers();
    const done = await pay(http, payer, payee, '5000');
    expect(done.res.body.status).toBe('COMPLETED');
    // Quoted and ordered before the stop: not authorized after it.
    const before = await quote(http, payer, payee, '1000');
    const pending = await order(http, payer, before.quote_id);

    // Support reads the state but does not stop.
    expect((await circuit(support, 'INTERNAL_TRANSFER')).stopped).toBe(false);
    await stop(support, 'INTERNAL_TRANSFER').expect(403);
    const stopped = await stop(fraud, 'INTERNAL_TRANSFER').expect(201);
    expect(stopped.body).toMatchObject({ circuit: 'INTERNAL_TRANSFER', stopped: true });
    expect((await stop(finance, 'INTERNAL_TRANSFER').expect(409)).body.error.details.reason).toBe(
      'CIRCUIT_STOPPED',
    );

    // No new quote.
    const refused = await http()
      .post('/v1/payment-quotes')
      .set(bearer(payer.accessToken))
      .set(idem())
      .send({
        payer_account_id: payer.accountId,
        beneficiary_lookup_id: await lookup(http, payer, payee),
        amount_minor: '1000',
        currency: 'XAF',
      })
      .expect(403);
    expect(refused.body.error).toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { reason: 'CIRCUIT_STOPPED', circuit: 'INTERNAL_TRANSFER' },
    });
    // No authorization of the order prepared before.
    const late = await authorize(http, payer, pending, await proofs(http, payer, pending)).expect(
      403,
    );
    expect(late.body.error.details.reason).toBe('CIRCUIT_STOPPED');

    // Consultation and claims go on.
    await balanceOf(http, payer);
    await http()
      .get(`/v1/payment-orders/${done.orderId}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    await openDispute(http, payer.accessToken, {
      category: 'DUPLICATE_PAYMENT',
      payment_order_id: done.orderId,
      description: 'Le paiement est parti deux fois',
    }).expect(201);

    await reopen('INTERNAL_TRANSFER');
    expect((await circuit(support, 'INTERNAL_TRANSFER')).stopped).toBe(false);
    const after = await pay(http, payer, payee, '1000');
    expect(after.res.body.status).toBe('COMPLETED');
  });

  it('reopening takes two people: finance prepares, fraud approves', async () => {
    await stop(finance, 'MERCHANT_PAYMENT').expect(201);
    // The circuit stopped is still the only one stopped.
    expect((await circuit(fraud, 'BILL_PAYMENT')).stopped).toBe(false);

    await opsRequest(http, fraud, {
      kind: 'CIRCUIT_REOPEN',
      reason: 'Je rouvre moi-même',
      circuit: 'MERCHANT_PAYMENT',
    }).expect(403);
    const req = await opsRequest(http, finance, {
      kind: 'CIRCUIT_REOPEN',
      reason: 'Cause corrigée et vérifiée',
      circuit: 'MERCHANT_PAYMENT',
    }).expect(201);
    const id = req.body.request_id as string;
    expect(req.body.approver_role).toBe('FRAUD');
    expect((await circuit(fraud, 'MERCHANT_PAYMENT')).pending_reopen_request_id).toBe(id);
    const twice = await opsRequest(http, finance2, {
      kind: 'CIRCUIT_REOPEN',
      reason: 'Encore une demande',
      circuit: 'MERCHANT_PAYMENT',
    }).expect(409);
    expect(twice.body.error.details.reason).toBe('REQUEST_PENDING');

    // Neither the initiator nor another finance member approves.
    await decide(http, finance, id).expect(403);
    await decide(http, finance2, id).expect(403);
    expect((await circuit(fraud, 'MERCHANT_PAYMENT')).stopped).toBe(true);
    const approved = await decide(http, fraud, id).expect(201);
    expect(approved.body.status).toBe('APPROVED');
    expect((await circuit(fraud, 'MERCHANT_PAYMENT')).stopped).toBe(false);

    // An open circuit is not reopened.
    const open = await opsRequest(http, finance, {
      kind: 'CIRCUIT_REOPEN',
      reason: 'Rien à rouvrir',
      circuit: 'MERCHANT_PAYMENT',
    }).expect(409);
    expect(open.body.error.details.reason).toBe('CIRCUIT_OPEN');

    const history = await http()
      .get('/v1/ops/circuits/MERCHANT_PAYMENT/events')
      .set(bearer(support.accessToken))
      .expect(200);
    expect(history.body.events.map((e: { action: string }) => e.action)).toEqual([
      'REOPEN',
      'STOP',
    ]);
    expect(history.body.events[0].request_id).toBe(id);
  });

  it('the database refuses a reopening without an approved request, and keeps the history', async () => {
    await stop(fraud, 'CASH_WITHDRAWAL').expect(201);
    const app = await ctx.owner.connect();
    try {
      await app.query('BEGIN');
      await app.query('SET LOCAL ROLE aurelius_app');
      await app.query('SAVEPOINT s');
      await expect(
        app.query(`UPDATE app.circuits SET stopped = false WHERE circuit = 'CASH_WITHDRAWAL'`),
      ).rejects.toThrow(/APPROVAL_REQUIRED/);
      await app.query('ROLLBACK TO SAVEPOINT s');
      await expect(
        app.query(`DELETE FROM app.circuit_events WHERE circuit = 'CASH_WITHDRAWAL'`),
      ).rejects.toThrow(/permission denied/);
      await app.query('ROLLBACK TO SAVEPOINT s');
      // A new debit of the stopped circuit is refused by the database itself.
      await expect(app.query(`SELECT app.require_circuit_open('CASH_WITHDRAWAL')`)).rejects.toThrow(
        /CIRCUIT_STOPPED: CASH_WITHDRAWAL/,
      );
    } finally {
      await app.query('ROLLBACK');
      app.release();
    }
    // Every circuit's debit entry points are guarded.
    const { rows } = await ctx.owner.query<{ table: string }>(
      `SELECT c.relname AS table FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgfoid = 'app.trg_circuit_new_debit'::regproc ORDER BY 1`,
    );
    expect(rows.map((r) => r.table)).toEqual([
      'cash_deposit_quotes',
      'cash_operations',
      'cash_withdrawal_quotes',
      'payment_orders',
      'payment_quotes',
      'payroll_items',
      'refund_orders',
      'refund_quotes',
    ]);
    await reopen('CASH_WITHDRAWAL');
  });
});

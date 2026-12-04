import { beforeAll, describe, expect, it } from 'vitest';
import { agentShop, deposit, fundFloat, openTill } from './agents-harness.js';
import { bearer, signUpActive, useApi } from './harness.js';
import { seedStaff, type StaffUser } from './ops-harness.js';
import { fund, idem, lookup, order, pay, quote } from './payments-harness.js';

/**
 * The business and security dashboard (spec ch. 24, ADR-0025), through the API. Its counts are
 * global, so this file runs against a database of its own.
 */
const { ctx, http } = useApi({}, { ownDatabase: true });
let fraud: StaffUser;
let support: StaffUser;

beforeAll(async () => {
  [fraud, support] = await Promise.all([
    seedStaff(http, ctx.owner, ['FRAUD']),
    seedStaff(http, ctx.owner, ['SUPPORT']),
  ]);
});

/** Today's business date in Douala. */
const today = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala' }).format(new Date());

const dashboard = (staff: StaffUser, from = today(), to = today()) =>
  http().get('/v1/ops/dashboard').query({ from, to }).set(bearer(staff.accessToken));

describe('business and security dashboard', () => {
  it('counts people, active users and payments, and never shows a person', async () => {
    // The seeds (simulated billers) create people too: count from here.
    const before = (await dashboard(fraud).expect(200)).body.business;
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 100_000n);
    for (const amount of ['1000', '2000']) {
      expect((await pay(http, payer, payee, amount)).res.body.status).toBe('COMPLETED');
    }
    // Quoted and ordered, never authorized: in progress, not a failure.
    await order(http, payer, (await quote(http, payer, payee, '500')).quote_id);
    // The same quote request sent twice with one key: the second one runs nothing.
    const key = idem();
    const body = {
      payer_account_id: payer.accountId,
      beneficiary_lookup_id: await lookup(http, payer, payee),
      amount_minor: '700',
      currency: 'XAF',
    };
    const first = await http()
      .post('/v1/payment-quotes')
      .set(bearer(payer.accessToken))
      .set(key)
      .send(body)
      .expect(201);
    const again = await http()
      .post('/v1/payment-quotes')
      .set(bearer(payer.accessToken))
      .set(key)
      .send(body)
      .expect(201);
    expect(again.body.quote_id).toBe(first.body.quote_id);

    const res = await dashboard(fraud).expect(200);
    expect(res.body.business.persons_created - before.persons_created).toBe(2);
    expect(res.body.business.accounts_created - before.accounts_created).toBe(2);
    expect(res.body.business).toMatchObject({
      active_users: 1,
      repeat_users: 1,
    });
    // Test funds are booked directly, not deposited: nothing entered from outside this month.
    const month = today().slice(0, 7);
    expect(res.body.business.cash_reduction).toMatchObject({
      period: 'MONTH',
      currency: 'XAF',
      merchant_withdrawals: 'NOT_AVAILABLE',
    });
    expect(
      (res.body.business.cash_reduction.months as { month: string }[]).find(
        (m) => m.month === month,
      ),
    ).toMatchObject({
      entries: 0,
      withdrawals: 0,
      electronic_payments: 2,
      cash_out_rate_bp: null,
      electronic_use_rate_bp: null,
    });
    const transfers = (res.body.business.payments as { kind: string }[]).find(
      (p) => p.kind === 'INTERNAL_TRANSFER',
    );
    expect(transfers).toMatchObject({
      created: 3,
      completed: 2,
      failed: 0,
      in_progress: 1,
      success_rate_bp: 10_000,
    });
    expect(res.body.security).toMatchObject({
      duplicates_absorbed: { replayed: 1, refused_while_running: 0 },
      circuits_stopped: [],
      reconciliation_open: { on_time: 0, overdue: 0 },
    });
    expect(res.body.security.risk_decisions.allowed).toBeGreaterThanOrEqual(2);
    expect(res.body.simulation).toBe(true);

    // Aggregates only: no account number, identifier or amount of a person.
    const text = JSON.stringify(res.body);
    for (const secret of [payer.accountNumber!, payee.accountNumber!, payer.accountId!]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain('amount_minor');

    const { rows } = await ctx.owner.query(
      `SELECT 1 FROM app.audit_events WHERE action = 'OPS_DASHBOARD_VIEWED' AND actor_user_id = $1`,
      [fraud.userId],
    );
    expect(rows).toHaveLength(2);
    // The repeat is kept with its route and time only: never the person or the key.
    const replays = await ctx.owner.query<Record<string, unknown>>(
      'SELECT * FROM app.idempotency_replays',
    );
    expect(replays.rows).toHaveLength(1);
    expect(Object.keys(replays.rows[0]!).sort()).toEqual(['at', 'id', 'outcome', 'route']);
  });

  it('cash reduction: a deposit enters once, then its use is compared with it', async () => {
    const thisMonth = async () =>
      (
        (await dashboard(fraud).expect(200)).body.business.cash_reduction.months as {
          month: string;
          entries: number;
          electronic_payments: number;
          electronic_use_rate_bp: number | null;
        }[]
      ).find((m) => m.month === today().slice(0, 7))!;
    const before = await thisMonth();
    const shop = await agentShop(http);
    await fundFloat(http, shop.owner, shop.orgId, '50000');
    const tillId = await openTill(http, shop.owner, shop.pointId);
    const customer = await signUpActive(http);
    const payee = await signUpActive(http);
    expect((await deposit(http, shop.owner, tillId, customer, '20000')).status).toBe(201);
    expect((await pay(http, customer, payee, '5000')).res.body.status).toBe('COMPLETED');

    const after = await thisMonth();
    // The agent's float is not a second entry: only the deposit counts.
    expect(after.entries - before.entries).toBe(1);
    expect(after.electronic_payments - before.electronic_payments).toBe(1);
    expect(after.electronic_use_rate_bp).toBeGreaterThan(0);
  });

  it('is for finance, fraud, compliance and audit, over 1 to 366 days', async () => {
    await dashboard(support).expect(403);
    const tooLong = await dashboard(fraud, '2025-01-01', '2026-12-31').expect(400);
    expect(tooLong.body.error.details.fields).toEqual(['from', 'to']);
    await dashboard(fraud, today(), '2020-01-01').expect(400);
  });
});

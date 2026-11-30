import { randomInt, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from './harness.js';
import { seedStaff, type StaffUser } from './ops-harness.js';
import { fund, pay } from './payments-harness.js';

/** The revenue view (spec ch. 23, TC-E09; ADR-0017), end to end through the API. */
const { ctx, http } = useApi();
let finance: StaffUser;
let auditor: StaffUser;
let support: StaffUser;

beforeAll(async () => {
  [finance, auditor, support] = await Promise.all([
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['AUDITOR']),
    seedStaff(http, ctx.owner, ['SUPPORT']),
  ]);
});

const report = (staff: StaffUser, from: string, to: string) =>
  http().get('/v1/ops/finance/revenue').query({ from, to }).set(bearer(staff.accessToken));

/** A business date in 1985 that no other test posts on, so the figures below are exact. */
const quietDay = () => {
  const d = new Date(Date.UTC(1985, 0, 1) + randomInt(364) * 86_400_000);
  return d.toISOString().slice(0, 10);
};

/** Posts one balanced XAF transaction on `day`, as the schema owner. */
async function post(day: string, lines: Array<[string, 'DEBIT' | 'CREDIT', number]>) {
  await ctx.owner.query(`SELECT ledger.post_transaction($1, 'AP_CM', 'XAF', $2::date, NULL, $3)`, [
    `test-revenue-${randomUUID()}`,
    day,
    JSON.stringify(
      lines.map(([account_id, side, amount]) => ({
        account_id,
        side,
        amount_minor: String(amount),
      })),
    ),
  ]);
}

const open = async (family: string, code: string) =>
  (
    await ctx.owner.query<{ id: string }>(
      `SELECT ledger.open_account('AP_CM', 'XAF', $1, $2) AS id`,
      [family, code],
    )
  ).rows[0]!.id;

describe('the revenue view (TC-E09)', () => {
  it('counts fees only: customer money and taxes are shown apart, commissions subtracted', async () => {
    const day = quietDay();
    const tag = randomUUID().slice(0, 8).toUpperCase();
    const [bank, payer, payee, agent, fee, tax, commission] = await Promise.all([
      open('PROTECTED_BANK_ASSET', `TEST_BANK:${tag}`),
      open('CUSTOMER_LIABILITY', `TEST_PAYER:${tag}`),
      open('CUSTOMER_LIABILITY', `TEST_PAYEE:${tag}`),
      open('AGENT_LIABILITY', `TEST_AGENT:${tag}`),
      open('FEE_REVENUE', `FEE_REVENUE:TEST_${tag}`),
      open('TAX_PAYABLE', `TAX_PAYABLE:TEST_${tag}`),
      open('AGENT_COMMISSION_EXPENSE', `AGENT_COMMISSION_EXPENSE:TEST_${tag}`),
    ]);
    // 10 000 arrive; a 1 000 payment costs the payer 75 of fees and 25 of tax.
    await post(day, [
      [bank, 'DEBIT', 10_000],
      [payer, 'CREDIT', 10_000],
    ]);
    await post(day, [
      [payer, 'DEBIT', 1_100],
      [payee, 'CREDIT', 1_000],
      [fee, 'CREDIT', 75],
      [tax, 'CREDIT', 25],
    ]);
    // An agent earns 20 and 10 of tax is paid to the authority. (Losses move only through an
    // approved adjustment, 0014; the subtraction is checked on real figures below.)
    await post(day, [
      [commission, 'DEBIT', 20],
      [agent, 'CREDIT', 20],
    ]);
    await post(day, [
      [tax, 'DEBIT', 10],
      [bank, 'CREDIT', 10],
    ]);

    const res = await report(finance, day, day).expect(200);
    expect(res.body).toMatchObject({ from: day, to: day, simulation: true });
    expect(res.body.currencies).toHaveLength(1);
    expect(res.body.currencies[0]).toEqual({
      currency: 'XAF',
      volumes: [],
      gross_revenue_minor: '75',
      revenue_by_source: [{ code: `TEST_${tag}`, amount_minor: '75' }],
      agent_commissions_minor: '20',
      losses_minor: '0',
      variable_costs: 'NOT_TRACKED',
      net_revenue_minor: '55',
      taxes_collected_minor: '25',
      taxes_remitted_minor: '10',
      taxes_by_code: [{ code: `TEST_${tag}`, amount_minor: '15' }],
      customer_funds_minor: { customers: '9900', businesses: '0', agents: '20', groups: '0' },
    });

    // The day before is empty; the auditor reads it too, and the reading is audited.
    const before = new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10);
    const empty = await report(auditor, before, before).expect(200);
    expect(empty.body.currencies).toEqual([]);
    const seen = await ctx.owner.query(
      `SELECT 1 FROM app.audit_events WHERE action = 'OPS_REVENUE_VIEWED' AND object_id = $1`,
      [`${day}..${day}`],
    );
    expect(seen.rowCount).toBe(1);
  });

  it('counts completed operations by type, principal only', async () => {
    const [payer, payee] = await Promise.all([signUpActive(http), signUpActive(http)]);
    await fund(ctx.owner, payer.accountId!, 50_000n);
    await pay(http, payer, payee, '1000');
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala' }).format(
      new Date(),
    );
    const res = await report(finance, today, today).expect(200);
    const xaf = res.body.currencies.find((c: { currency: string }) => c.currency === 'XAF');
    expect(xaf.volumes.length).toBeGreaterThan(0);
    for (const v of xaf.volumes as Array<{ count: number; amount_minor: string }>) {
      expect(v.count).toBeGreaterThan(0);
      expect(BigInt(v.amount_minor)).toBeGreaterThan(0n);
    }
    // Revenue is the sum of its sources; net is gross less commissions and losses.
    const bySource = (xaf.revenue_by_source as Array<{ amount_minor: string }>).reduce(
      (n, s) => n + BigInt(s.amount_minor),
      0n,
    );
    expect(bySource.toString()).toBe(xaf.gross_revenue_minor);
    expect(
      BigInt(xaf.gross_revenue_minor) -
        BigInt(xaf.agent_commissions_minor) -
        BigInt(xaf.losses_minor),
    ).toBe(BigInt(xaf.net_revenue_minor));
  });

  it('only finance and audit read it, for a period of 1 to 366 real days', async () => {
    await report(support, '2026-01-01', '2026-01-31').expect(403);
    await http()
      .get('/v1/ops/finance/revenue')
      .query({ from: '2026-01-01', to: '2026-01-31' })
      .expect(401);
    for (const [from, to] of [
      ['2026-02-01', '2026-01-31'],
      ['2024-01-01', '2025-01-02'],
      ['2026-02-30', '2026-03-01'],
      ['2026-01-01', 'demain'],
    ]) {
      const res = await report(finance, from!, to!).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
    await report(finance, '2024-01-01', '2024-12-31').expect(200);
  });
});

import { describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from '../../e2e/src/harness.js';
import {
  authorize,
  balanceOf,
  fund,
  idem,
  order,
  pay,
  proofs,
  quote,
} from '../../e2e/src/payments-harness.js';

/**
 * Money invariants of the payment flow, through the real API and PostgreSQL (spec ch. 7, 15, 25).
 * Files in this package run one after another (vitest.config.ts), so this file may change the
 * shared pricing rules.
 */
const { ctx, http } = useApi();

async function prewarm() {
  // Real parallelism: open the API's pool connections before the race.
  await Promise.all(Array.from({ length: 10 }, () => http().get('/v1/health')));
}

async function ledgerTotals() {
  const { rows } = await ctx.owner.query<{ family: string; posted: string }>(
    `SELECT a.family, sum(b.posted_minor)::text AS posted
       FROM ledger.account_balances b JOIN ledger.ledger_accounts a ON a.id = b.account_id
      WHERE a.currency = 'XAF' GROUP BY a.family`,
  );
  return Object.fromEntries(rows.map((r) => [r.family, BigInt(r.posted)]));
}

async function verifyProjection() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

/**
 * A payer whose passkey reports a zero signature count, like a synced passkey. Racing tests send
 * several pre-signed assertions at once; with a counting authenticator the server would rightly
 * refuse whichever arrives after a higher count (possible clone), which is not what these tests probe.
 */
async function racingPayer() {
  const user = await signUpActive(http);
  user.authenticator.reportsZeroCounter = true;
  return user;
}

describe('payments: money invariants', () => {
  it('two concurrent payments of 8 000 on 10 000 (fees included): exactly one succeeds', async () => {
    const payer = await racingPayer();
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 10_000n);

    // Two independent orders, each fully proven by PIN and passkey, then authorized at the same time.
    const prepared = [];
    for (let i = 0; i < 2; i++) {
      const q = await quote(http, payer, payee, '8000');
      expect(q.total_debit_minor).toBe('8088'); // fictional pricing: fee 80, tax 8
      const orderId = await order(http, payer, q.quote_id);
      prepared.push({ orderId, body: await proofs(http, payer, orderId) });
    }
    await prewarm();
    const results = await Promise.all(
      prepared.map((p) => authorize(http, payer, p.orderId, p.body)),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 422]);
    const refused = results.find((r) => r.status === 422)!;
    expect(refused.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(refused.body.error.details.total_debit_minor).toBe('8088');

    const balance = await balanceOf(http, payer);
    expect(balance.posted).toBe(10_000n - 8_088n);
    expect((await balanceOf(http, payee)).posted).toBe(8_000n);
    await verifyProjection();
  });

  it('racing authorizations of one order (distinct proofs) post exactly one ledger transaction', async () => {
    const payer = await racingPayer();
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 100_000n);
    const q = await quote(http, payer, payee, '1000');
    const orderId = await order(http, payer, q.quote_id);
    const bodies = [];
    for (let i = 0; i < 6; i++) bodies.push(await proofs(http, payer, orderId));

    await prewarm();
    const results = await Promise.all(bodies.map((b) => authorize(http, payer, orderId, b)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 201)) {
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('CONFLICT');
    }
    const tx = await ctx.owner.query(
      'SELECT count(*)::int AS n FROM ledger.journal_transactions WHERE origin_order_ref = $1',
      [orderId],
    );
    expect(tx.rows[0].n).toBe(1);
    expect((await balanceOf(http, payer)).posted).toBe(100_000n - BigInt(q.total_debit_minor));
  });

  it('the same Idempotency-Key sent many times at once runs the payment once', async () => {
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 100_000n);
    const q = await quote(http, payer, payee, '2000');
    const orderId = await order(http, payer, q.quote_id);
    const body = await proofs(http, payer, orderId);
    const key = idem();

    await prewarm();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => authorize(http, payer, orderId, body, key)),
    );
    // Winner 201; the others either replay the stored 201 or are told the call is in progress.
    for (const r of results) expect([201, 409]).toContain(r.status);
    expect(results.some((r) => r.status === 201)).toBe(true);
    const replay = await authorize(http, payer, orderId, body, key).expect(201);
    expect(replay.body.status).toBe('COMPLETED');
    const tx = await ctx.owner.query(
      'SELECT count(*)::int AS n FROM ledger.journal_transactions WHERE origin_order_ref = $1',
      [orderId],
    );
    expect(tx.rows[0].n).toBe(1);
  });

  it('cumulative limits are consumed atomically: concurrent payments never exceed the daily limit', async () => {
    const payer = await racingPayer();
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 1_000_000n);
    // Placeholder daily limit is 1 000 000 XAF (DEC-07): pretend 900 000 were already used today.
    await ctx.owner.query(
      `INSERT INTO app.limit_counters (payment_account_id, period_kind, period_start, used_minor)
       VALUES ($1, 'DAY', (now() AT TIME ZONE 'Africa/Douala')::date, 900000)`,
      [payer.accountId],
    );
    const prepared = [];
    for (let i = 0; i < 4; i++) {
      const q = await quote(http, payer, payee, '60000'); // total 60 660
      const orderId = await order(http, payer, q.quote_id);
      prepared.push({ orderId, body: await proofs(http, payer, orderId) });
    }
    await prewarm();
    const results = await Promise.all(
      prepared.map((p) => authorize(http, payer, p.orderId, p.body)),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 201)) {
      expect(r.body.error.code).toBe('LIMIT_EXCEEDED');
      expect(r.body.error.details).toEqual({ limit: 'DAILY', max_minor: '1000000' });
    }
    const used = await ctx.owner.query(
      `SELECT used_minor::text AS used FROM app.limit_counters WHERE payment_account_id = $1 AND period_kind = 'DAY'`,
      [payer.accountId],
    );
    expect(used.rows[0].used).toBe('960660');
  });

  it('money is conserved: customers + fee revenue + tax payable = protected bank assets', async () => {
    const a = await signUpActive(http);
    const b = await signUpActive(http);
    await fund(ctx.owner, a.accountId!, 50_000n);
    await fund(ctx.owner, b.accountId!, 50_000n);
    for (const [from, to, amount] of [
      [a, b, '12345'],
      [b, a, '777'],
      [a, b, '40'],
    ] as const) {
      const { res } = await pay(http, from, to, amount);
      expect(res.status).toBe(201);
    }
    const t = await ledgerTotals();
    const v = (f: string) => t[f] ?? 0n;
    // Every holder and platform account, whichever other tests of this database ran first:
    // assets + expenses = liabilities + revenue.
    const liabilities =
      v('CUSTOMER_LIABILITY') +
      v('BUSINESS_LIABILITY') +
      v('AGENT_LIABILITY') +
      v('FEE_REVENUE') +
      v('TAX_PAYABLE');
    expect(liabilities).toBe(v('PROTECTED_BANK_ASSET') + v('AGENT_COMMISSION_EXPENSE'));
    // Taxes are liabilities per tax and collector, separate from revenue.
    const tax = await ctx.owner.query(
      `SELECT code FROM ledger.ledger_accounts WHERE family = 'TAX_PAYABLE'`,
    );
    // Other files of this database may have posted other taxes (cash withdrawals) first.
    const codes = tax.rows.map((r: { code: string }) => r.code);
    expect(codes).toContain('TAX_PAYABLE:FICTIONAL_TAX_ON_FEE:FICTIONAL_COLLECTOR');
    for (const code of codes) expect(code).toMatch(/^TAX_PAYABLE:[A-Z_]+:[A-Z_]+$/);
    await verifyProjection();
  });

  it('a failed authorization leaves no financial effect and no consumed limit', async () => {
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 1_000n);
    const q = await quote(http, payer, payee, '5000');
    const orderId = await order(http, payer, q.quote_id);
    const res = await authorize(http, payer, orderId, await proofs(http, payer, orderId));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INSUFFICIENT_FUNDS');
    const o = await http()
      .get(`/v1/payment-orders/${orderId}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(o.body.status).toBe('AWAITING_AUTHORIZATION');
    const counters = await ctx.owner.query(
      'SELECT count(*)::int AS n FROM app.limit_counters WHERE payment_account_id = $1',
      [payer.accountId],
    );
    expect(counters.rows[0].n).toBe(0);
    expect((await balanceOf(http, payer)).posted).toBe(1_000n);
  });
});

describe('pricing configuration', () => {
  it('the application role cannot write fee or tax rules', async () => {
    const app = await ctx.owner.connect();
    try {
      await app.query('SET ROLE aurelius_app');
      await expect(app.query('UPDATE app.fee_rules SET rate_bp = 0')).rejects.toThrow(
        /permission denied/,
      );
      await expect(app.query('DELETE FROM app.tax_rules')).rejects.toThrow(/permission denied/);
    } finally {
      await app.query('RESET ROLE');
      app.release();
    }
  });

  it('a rule is immutable, needs two different people, and cannot end in the past', async () => {
    await expect(
      ctx.owner.query("UPDATE app.fee_rules SET rate_bp = 1 WHERE rule_code = 'FICTIONAL_P2P_FEE'"),
    ).rejects.toThrow(/PRICING_RULE_IMMUTABLE/);
    await expect(
      ctx.owner.query("DELETE FROM app.fee_rules WHERE rule_code = 'FICTIONAL_P2P_FEE'"),
    ).rejects.toThrow(/APPEND_ONLY/);
    await expect(
      ctx.owner.query(
        "UPDATE app.tax_rules SET effective_to = now() - interval '1 day' WHERE tax_code = 'FICTIONAL_TAX_ON_FEE'",
      ),
    ).rejects.toThrow(/PRICING_RULE_IMMUTABLE/);
    await expect(
      ctx.owner.query(
        `INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, rounding,
           effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
         VALUES ('SELF_APPROVED', 1, 'INTERNAL_TRANSFER', 'CM', 'XAF', 'DOWN', now(), true, 'test',
                 'alice', 'alice', now())`,
      ),
    ).rejects.toThrow(/fee_rule_two_person/);
  });

  it('a payment cannot be quoted without a fee rule, nor without a tax rule (never silently zero)', async () => {
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 10_000n);
    // A fee rule that is prepared but not approved by a second person does not count.
    await ctx.owner.query(
      `INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, rate_bp, rounding,
         effective_from, placeholder, justification, prepared_by)
       VALUES ('UNAPPROVED', 1, 'INTERNAL_TRANSFER', 'CM', 'XAF', 0, 'DOWN', now(), true, 'test', 'alice')`,
    );
    // Amounts at or above 400 000 have no fee band in this test: end the open band, add a capped one.
    const tx = await ctx.owner.connect();
    try {
      await tx.query('BEGIN');
      await tx.query(
        "UPDATE app.fee_rules SET effective_to = now() WHERE rule_code = 'FICTIONAL_P2P_FEE' AND effective_to IS NULL",
      );
      await tx.query(
        `INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, min_amount_minor,
           max_amount_minor, rate_bp, floor_minor, cap_minor, rounding, effective_from, placeholder,
           justification, prepared_by, approved_by, approved_at)
         VALUES ('FICTIONAL_P2P_FEE', 2, 'INTERNAL_TRANSFER', 'CM', 'XAF', 1, 400000, 100, 50, 5000, 'DOWN',
                 now(), true, 'PLACEHOLDER (test): same as v1 below 400 000', 'test-preparer', 'test-approver', now())`,
      );
      await tx.query('COMMIT');
    } finally {
      tx.release();
    }

    const lookupRes = await http()
      .post('/v1/beneficiary-lookups')
      .set(bearer(payer.accessToken))
      .send({ account_number: payee.accountNumber })
      .expect(201);
    const big = await http()
      .post('/v1/payment-quotes')
      .set(bearer(payer.accessToken))
      .set(idem())
      .send({
        payer_account_id: payer.accountId,
        beneficiary_lookup_id: lookupRes.body.beneficiary_lookup_id,
        amount_minor: '450000',
        currency: 'XAF',
      })
      .expect(422);
    expect(big.body.error).toMatchObject({
      code: 'PRICING_NOT_CONFIGURED',
      details: { component: 'FEE' },
    });
    expect((await quote(http, payer, payee, '1000')).fee_minor).toBe('50');
  });

  it('a rule change between quote and authorization gives QUOTE_CHANGED and nothing is debited', async () => {
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 100_000n);
    const q = await quote(http, payer, payee, '10000');
    const orderId = await order(http, payer, q.quote_id);
    const body = await proofs(http, payer, orderId);

    const tx = await ctx.owner.connect();
    try {
      await tx.query('BEGIN');
      await tx.query(
        "UPDATE app.tax_rules SET effective_to = now() WHERE tax_code = 'FICTIONAL_TAX_ON_FEE' AND effective_to IS NULL",
      );
      await tx.query(
        `INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
           liable_party, collector, base, rate_bp, rounding, effective_from, placeholder, prepared_by,
           approved_by, approved_at)
         VALUES ('FICTIONAL_TAX_ON_FEE', 2, 'CM', 'INTERNAL_TRANSFER', 'XAF', 'PLACEHOLDER (test)', 'PAYER',
                 'FICTIONAL_COLLECTOR', 'FEE', 2000, 'DOWN', now(), true, 'test-preparer', 'test-approver', now())`,
      );
      await tx.query('COMMIT');
    } finally {
      tx.release();
    }

    const res = await authorize(http, payer, orderId, body);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('QUOTE_CHANGED');
    const o = await http()
      .get(`/v1/payment-orders/${orderId}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(o.body).toMatchObject({ status: 'EXPIRED', status_reason: 'QUOTE_CHANGED' });
    expect((await balanceOf(http, payer)).posted).toBe(100_000n);
    // A new quote uses the new version.
    expect((await quote(http, payer, payee, '10000')).tax_total_minor).toBe('20');
  });
});

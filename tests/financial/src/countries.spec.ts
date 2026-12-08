import { describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from '../../e2e/src/harness.js';
import { fund, idem, lookup, pay } from '../../e2e/src/payments-harness.js';

/**
 * ADR-0026, step 2: countries, currencies and time zones are configuration. A second, test-only
 * country (ZZ, an ISO code reserved for private use) with a time zone far from Douala shows that
 * the code names no country: opening, limit periods and pricing all follow app.countries.
 */
const { ctx, http } = useApi();

const ZZ = 'ZZ';
const ZZ_TIME_ZONE = 'Pacific/Kiritimati'; // UTC+14: its date differs from Douala's most hours.

async function addTestCountry() {
  await ctx.owner.query(
    `INSERT INTO app.countries (code, currency, time_zone, opening_enabled)
     VALUES ($1, 'XAF', $2, true) ON CONFLICT (code) DO NOTHING`,
    [ZZ, ZZ_TIME_ZONE],
  );
}

/** TEST-ONLY fictional rules for ZZ (same shape as the CM placeholders); never a real price. */
async function addTestPricing() {
  await ctx.owner.query(
    `INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
       min_amount_minor, max_amount_minor, fixed_minor, rate_bp, floor_minor, cap_minor, rounding,
       effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
     VALUES ('TEST_ZZ_P2P_FEE', 1, 'INTERNAL_TRANSFER', 'ZZ', 'XAF', 'APP', 1, NULL, 0, 100, 50,
       5000, 'DOWN', '2026-01-01T00:00:00Z', true, 'TEST ONLY: fictional fee for country ZZ',
       'test:preparer', 'test:approver', '2026-11-29T00:00:00Z')
     ON CONFLICT (rule_code, version) DO NOTHING`,
  );
  await ctx.owner.query(
    `INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency,
       legal_basis, liable_party, collector, base, fixed_minor, rate_bp, threshold_minor, cap_minor,
       rounding, effective_from, placeholder, prepared_by, approved_by, approved_at)
     VALUES ('TEST_ZZ_TAX_ON_FEE', 1, 'ZZ', 'INTERNAL_TRANSFER', 'XAF',
       'TEST ONLY: fictional tax for country ZZ', 'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000,
       0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true, 'test:preparer', 'test:approver',
       '2026-11-29T00:00:00Z')
     ON CONFLICT (tax_code, version) DO NOTHING`,
  );
}

describe('countries are configuration (ADR-0026)', () => {
  it('the app role changes them only through an approved request, with a real time zone', async () => {
    const db = await ctx.owner.connect();
    try {
      await db.query('SET ROLE aurelius_app');
      await expect(
        db.query("UPDATE app.countries SET opening_enabled = false WHERE code = 'CM'"),
      ).rejects.toThrow(/APPROVAL_REQUIRED/); // two-person request (ADR-0027)
      await expect(
        db.query("UPDATE app.platform_settings SET accounting_time_zone = 'UTC'"),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await db.query('RESET ROLE');
      db.release();
    }
    await expect(
      ctx.owner.query(
        "INSERT INTO app.countries (code, currency, time_zone) VALUES ('ZY', 'XAF', 'Mars/Base')",
      ),
    ).rejects.toThrow(/INVALID_TIME_ZONE/);
    // Every country column can only name a configured country.
    const fks = await ctx.owner.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE contype = 'f' AND confrelid = 'app.countries'::regclass ORDER BY conname`,
    );
    expect(fks.rows.map((r) => r.conname)).toEqual(
      expect.arrayContaining([
        'fee_rules_country_fk',
        'organizations_country_fk',
        'payment_accounts_country_fk',
        'tax_rules_jurisdiction_fk',
        'users_country_fk',
      ]),
    );
  });

  it('opens an account in a newly configured country, and refuses one that is not', async () => {
    await http()
      .post('/v1/registrations')
      .send({ language: 'fr', country: 'ZY', terms_version: '2026-11-draft' })
      .expect(400);
    await addTestCountry();
    const list = await http().get('/v1/countries').expect(200);
    expect(list.body.countries).toContainEqual({
      code: ZZ,
      currency: 'XAF',
      currency_decimals: 0,
      time_zone: ZZ_TIME_ZONE,
    });
    const user = await signUpActive(http, undefined, ZZ);
    expect(user.accountNumber).toMatch(/^APZZ\d{16}$/);
  });

  it('never prices or limits a payment in a country without decided values', async () => {
    await addTestCountry();
    const [payer, payee] = await Promise.all([
      signUpActive(http, undefined, ZZ),
      signUpActive(http, undefined, ZZ),
    ]);
    await fund(ctx.owner, payer.accountId!, 100_000n);
    const tryQuote = async () =>
      http()
        .post('/v1/payment-quotes')
        .set(bearer(payer.accessToken))
        .set(idem())
        .send({
          payer_account_id: payer.accountId,
          beneficiary_lookup_id: await lookup(http, payer, payee),
          amount_minor: '10000',
          currency: 'XAF',
        });
    // No fee or tax rule for ZZ: refused, never priced at zero (money rule 7).
    const noRules = await tryQuote();
    expect(noRules.status).toBe(422);
    expect(noRules.body.error.code).toBe('PRICING_NOT_CONFIGURED');
    // With TEST-ONLY rules, still refused: ZZ has no limits of its own and never inherits CM's.
    await addTestPricing();
    const noLimits = await tryQuote();
    expect(noLimits.status).toBe(422);
    expect(noLimits.body.error).toMatchObject({
      code: 'PRICING_NOT_CONFIGURED',
      details: { component: 'LIMITS' },
    });
    await http()
      .get(`/v1/accounts/${payer.accountId}/limits`)
      .set(bearer(payer.accessToken))
      .expect(422);
    expect(
      (await ctx.owner.query('SELECT app.account_time_zone($1) AS tz', [payer.accountId])).rows[0],
    ).toEqual({ tz: ZZ_TIME_ZONE });
  });

  it("counts daily and monthly limits on the business day of the account's country", async () => {
    // The country's time zone is data: moved for this test only, then put back.
    await ctx.owner.query("UPDATE app.countries SET time_zone = $1 WHERE code = 'CM'", [
      ZZ_TIME_ZONE,
    ]);
    try {
      const [payer, payee] = await Promise.all([signUpActive(http), signUpActive(http)]);
      await fund(ctx.owner, payer.accountId!, 100_000n);
      const { res, quote: paid } = await pay(http, payer, payee, '10000');
      expect(res.status).toBe(201);

      const counters = await ctx.owner.query<{
        period_kind: string;
        start: string;
        expected: string;
      }>(
        `SELECT period_kind, period_start::text AS start,
                CASE period_kind WHEN 'DAY' THEN (now() AT TIME ZONE $2)::date::text
                     ELSE date_trunc('month', now() AT TIME ZONE $2)::date::text END AS expected
           FROM app.limit_counters WHERE payment_account_id = $1 ORDER BY period_kind`,
        [payer.accountId, ZZ_TIME_ZONE],
      );
      expect(counters.rows.map((r) => r.period_kind)).toEqual(['DAY', 'MONTH']);
      for (const r of counters.rows) expect(r.start).toBe(r.expected);

      const limits = await http()
        .get(`/v1/accounts/${payer.accountId}/limits`)
        .set(bearer(payer.accessToken))
        .expect(200);
      expect(limits.body.time_zone).toBe(ZZ_TIME_ZONE);
      expect(limits.body.daily.period_start).toBe(
        counters.rows.find((r) => r.period_kind === 'DAY')!.start,
      );
      expect(limits.body.daily.used_minor).toBe(paid.total_debit_minor);
    } finally {
      await ctx.owner.query(
        "UPDATE app.countries SET time_zone = 'Africa/Douala' WHERE code = 'CM'",
      );
    }
    const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
    expect(rows).toEqual([]);
  });
});

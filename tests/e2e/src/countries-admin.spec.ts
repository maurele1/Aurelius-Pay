import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from './harness.js';
import { decide, opsRequest, seedStaff, type StaffUser } from './ops-harness.js';

/**
 * Countries in the operations portal (ADR-0027): COMPLIANCE prepares, FINANCE approves, never the
 * same person; the database refuses any other change. Own database: it adds countries.
 */
const { ctx, http } = useApi({}, { ownDatabase: true });
let compliance: StaffUser;
let finance: StaffUser;
let both: StaffUser;
let support: StaffUser;

beforeAll(async () => {
  [compliance, finance, both, support] = await Promise.all([
    seedStaff(http, ctx.owner, ['COMPLIANCE']),
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['COMPLIANCE', 'FINANCE']),
    seedStaff(http, ctx.owner, ['SUPPORT']),
  ]);
});

const gabon = {
  code: 'GA',
  currency: 'XAF',
  time_zone: 'Africa/Libreville',
  opening_enabled: true,
  partner_bank: 'SIMULATED',
  partner_bank_name: 'Banque partenaire (simulation)',
  link_domain: 'ga.example.com',
  hosting_provider: 'Fournisseur de test',
  hosting_region: 'Région de test',
};

const change = (staff: StaffUser, country: Record<string, unknown>) =>
  opsRequest(http, staff, { kind: 'COUNTRY_CHANGE', reason: 'Ouverture décidée', country });

const list = (staff: StaffUser) => http().get('/v1/ops/countries').set(bearer(staff.accessToken));

describe('countries in the operations portal (ADR-0027)', () => {
  it('lists the countries with their bank, domain and hosting, for the roles that need them', async () => {
    const res = await list(compliance).expect(200);
    expect(res.body.countries).toContainEqual(
      expect.objectContaining({ code: 'CM', currency: 'XAF', partner_bank: 'SIMULATED' }),
    );
    expect(res.body).toMatchObject({ bank_connectors: ['SIMULATED'], can_prepare: true });
    expect((await list(support)).status).toBe(403);
  });

  it('adds a country only with a second person, who is never the initiator', async () => {
    // Only COMPLIANCE prepares.
    expect((await change(finance, gabon)).status).toBe(403);
    const mine = await change(both, gabon).expect(201);
    // The initiator cannot approve, even holding FINANCE.
    expect((await decide(http, both, mine.body.request_id)).status).toBe(403);
    // One pending change per country.
    expect((await change(compliance, gabon)).status).toBe(409);
    await decide(http, finance, mine.body.request_id).expect(201);

    const after = await list(compliance).expect(200);
    expect(after.body.countries).toContainEqual(expect.objectContaining(gabon));
    const open = await http().get('/v1/countries').expect(200);
    expect(open.body.countries).toContainEqual({
      code: 'GA',
      currency: 'XAF',
      currency_decimals: 0,
      time_zone: 'Africa/Libreville',
    });
    // Accounts can now be opened there; nothing can be paid until fees, taxes and limits exist.
    const user = await signUpActive(http, undefined, 'GA');
    expect(user.accountNumber).toMatch(/^APGA\d{16}$/);

    const history = await ctx.owner.query<{ action: string; request_id: string }>(
      "SELECT action, request_id FROM app.country_events WHERE code = 'GA'",
    );
    expect(history.rows).toEqual([{ action: 'ADDED', request_id: mine.body.request_id }]);
  });

  it('changes the bank and closes the opening of a country, never its currency', async () => {
    const closing = await change(compliance, {
      ...gabon,
      opening_enabled: false,
      partner_bank_name: null,
      link_domain: null,
    }).expect(201);
    await decide(http, finance, closing.body.request_id).expect(201);
    const open = await http().get('/v1/countries').expect(200);
    expect(open.body.countries.map((c: { code: string }) => c.code)).not.toContain('GA');

    const res = await change(compliance, { ...gabon, currency: 'EUR' });
    expect(res.status).toBe(400);
  });

  it('refuses an unknown bank connector, currency or time zone before any request exists', async () => {
    for (const bad of [
      { ...gabon, code: 'GQ', partner_bank: 'NOT_BUILT' },
      { ...gabon, code: 'GQ', currency: 'ABC' },
      { ...gabon, code: 'GQ', time_zone: 'Africa/Nowhere' },
    ]) {
      expect((await change(compliance, bad)).status).toBe(400);
    }
  });

  it('the database refuses a country change without an approved request, or different from it', async () => {
    const db = await ctx.owner.connect();
    try {
      await db.query('SET ROLE aurelius_app');
      await expect(
        db.query("UPDATE app.countries SET opening_enabled = false WHERE code = 'CM'"),
      ).rejects.toThrow(/APPROVAL_REQUIRED/);
      await expect(db.query("DELETE FROM app.countries WHERE code = 'CM'")).rejects.toThrow(
        /permission denied|COUNTRY_IMMUTABLE/,
      );
      // An approved request for GA cannot be reused to write something else.
      const { rows } = await ctx.owner.query<{ id: string }>(
        `SELECT id FROM app.ops_requests WHERE kind = 'COUNTRY_CHANGE' AND status = 'APPROVED'
          ORDER BY created_at LIMIT 1`,
      );
      await expect(
        db.query(
          `UPDATE app.countries SET hosting_region = 'Ailleurs', change_request_id = $1
            WHERE code = 'GA'`,
          [rows[0]!.id],
        ),
      ).rejects.toThrow(/APPROVAL_MISMATCH|APPROVAL_REQUIRED/);
    } finally {
      await db.query('RESET ROLE');
      db.release();
    }
  });
});

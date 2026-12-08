import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, useApi } from './harness.js';
import { decide, opsRequest, seedStaff, type StaffUser } from './ops-harness.js';

/**
 * Funding methods per country (ADR-0028, diaspora plan step 1): every method starts closed;
 * COMPLIANCE prepares a change, FINANCE approves it, never the same person; the database refuses
 * any other change. Own database: it opens methods.
 */
const { ctx, http } = useApi({}, { ownDatabase: true });
let compliance: StaffUser;
let finance: StaffUser;
let both: StaffUser;
let support: StaffUser;
let fraud: StaffUser;

beforeAll(async () => {
  [compliance, finance, both, support, fraud] = await Promise.all([
    seedStaff(http, ctx.owner, ['COMPLIANCE']),
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['COMPLIANCE', 'FINANCE']),
    seedStaff(http, ctx.owner, ['SUPPORT']),
    seedStaff(http, ctx.owner, ['FRAUD']),
  ]);
});

const momo = {
  country: 'CM',
  method: 'MTN_MOMO',
  connector: 'SIMULATED',
  provider_name: 'Agrégateur de test',
  enabled: true,
};

const change = (staff: StaffUser, funding_method: Record<string, unknown>) =>
  opsRequest(http, staff, {
    kind: 'FUNDING_METHOD_CHANGE',
    reason: 'Ouverture en simulation',
    funding_method,
  });

const adminList = (staff: StaffUser) =>
  http().get('/v1/ops/funding-methods').set(bearer(staff.accessToken));

describe('funding methods per country (ADR-0028)', () => {
  it('starts with the four methods of Cameroon, all simulated and closed', async () => {
    const res = await adminList(compliance).expect(200);
    expect(res.body.funding_methods).toEqual(
      ['CARD', 'CORRIDOR_PARTNER', 'MTN_MOMO', 'ORANGE_MONEY'].map((method) =>
        expect.objectContaining({
          country: 'CM',
          method,
          connector: 'SIMULATED',
          enabled: false,
          simulation: true,
        }),
      ),
    );
    expect(res.body).toMatchObject({ connectors: ['SIMULATED'], can_prepare: true });
    expect((await adminList(support)).status).toBe(403);
    // Customers see no open method yet.
    const open = await http().get('/v1/funding-methods?country=CM').expect(200);
    expect(open.body).toEqual({ country: 'CM', funding_methods: [] });
    expect((await http().get('/v1/funding-methods?country=cm')).status).toBe(400);
  });

  it('opens a method only with a second person, who is never the initiator', async () => {
    expect((await change(finance, momo)).status).toBe(403);
    const mine = await change(both, momo).expect(201);
    expect((await decide(http, both, mine.body.request_id)).status).toBe(403);
    // One pending change per country and method.
    expect((await change(compliance, momo)).status).toBe(409);
    await decide(http, finance, mine.body.request_id).expect(201);

    const open = await http().get('/v1/funding-methods?country=CM').expect(200);
    expect(open.body.funding_methods).toEqual([
      { method: 'MTN_MOMO', provider_name: 'Agrégateur de test', simulation: true },
    ]);
    const history = await ctx.owner.query<{ action: string; request_id: string | null }>(
      `SELECT action, request_id FROM app.funding_method_events
        WHERE country = 'CM' AND method = 'MTN_MOMO' ORDER BY at`,
    );
    expect(history.rows).toEqual([
      { action: 'ADDED', request_id: null },
      { action: 'CHANGED', request_id: mine.body.request_id },
    ]);
  });

  it('closes a method again through the same request', async () => {
    const closing = await change(compliance, { ...momo, enabled: false }).expect(201);
    await decide(http, finance, closing.body.request_id).expect(201);
    const open = await http().get('/v1/funding-methods?country=CM').expect(200);
    expect(open.body.funding_methods).toEqual([]);
  });

  it('refuses an unknown connector, method or country before any request exists', async () => {
    expect((await change(compliance, { ...momo, connector: 'NOT_BUILT' })).status).toBe(400);
    expect((await change(compliance, { ...momo, method: 'PAYPAL' })).status).toBe(400);
    expect((await change(compliance, { ...momo, country: 'QQ' })).status).toBe(400);
  });

  it('the database refuses a change without an approved request, or different from it', async () => {
    const db = await ctx.owner.connect();
    try {
      await db.query('SET ROLE aurelius_app');
      await expect(
        db.query("UPDATE app.funding_methods SET enabled = true WHERE country = 'CM'"),
      ).rejects.toThrow(/APPROVAL_REQUIRED/);
      await expect(
        db.query("DELETE FROM app.funding_methods WHERE country = 'CM'"),
      ).rejects.toThrow(/permission denied|FUNDING_METHOD_IMMUTABLE/);
      await expect(
        db.query("DELETE FROM app.funding_method_events WHERE country = 'CM'"),
      ).rejects.toThrow(/permission denied|append/i);
      const { rows } = await ctx.owner.query<{ id: string }>(
        `SELECT id FROM app.ops_requests WHERE kind = 'FUNDING_METHOD_CHANGE' AND status = 'APPROVED'
          ORDER BY created_at LIMIT 1`,
      );
      // An approved request for MTN MoMo cannot open Orange Money.
      await expect(
        db.query(
          `UPDATE app.funding_methods SET enabled = true, change_request_id = $1
            WHERE country = 'CM' AND method = 'ORANGE_MONEY'`,
          [rows[0]!.id],
        ),
      ).rejects.toThrow(/APPROVAL_MISMATCH/);
    } finally {
      await db.query('RESET ROLE');
      db.release();
    }
  });

  it('adds the three funding circuits to the emergency stop', async () => {
    const res = await http().get('/v1/ops/circuits').set(bearer(fraud.accessToken)).expect(200);
    const names = res.body.circuits.map((c: { circuit: string }) => c.circuit);
    expect(names).toEqual(
      expect.arrayContaining(['MOBILE_MONEY_TOPUP', 'CARD_TOPUP', 'INBOUND_TRANSFER']),
    );
  });
});

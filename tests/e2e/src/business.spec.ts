import { describe, expect, it } from 'vitest';
import { FakeAuthenticator } from './fake-authenticator.js';
import { bearer, login, signUpActive, startSignup, useApi } from './harness.js';
import {
  BUSINESS_ORIGIN,
  createLocation,
  createOrg,
  grant,
  linkBusiness,
  registrationNumber,
} from './business-harness.js';
import { idem } from './payments-harness.js';

const { ctx, http } = useApi();

describe('device links to the Business portal', () => {
  it('give the computer its own passkey and a BUSINESS session, once', async () => {
    const user = await signUpActive(http);
    const link = await http()
      .post('/v1/auth/device-links')
      .set(bearer(user.accessToken))
      .expect(201);
    expect(link.body.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);

    // Lower case, no dash: same code.
    const redeemed = await http()
      .post('/v1/auth/device-links/redeem')
      .send({ code: (link.body.code as string).replace('-', '').toLowerCase() })
      .expect(200);
    // Single use.
    await http().post('/v1/auth/device-links/redeem').send({ code: link.body.code }).expect(401);

    const token = redeemed.body.link_token as string;
    // The link token opens nothing but passkey registration.
    await http().get('/v1/accounts').set(bearer(token)).expect(403);
    await http().get('/v1/organizations').set(bearer(token)).expect(403);

    // A passkey created outside the portal is refused.
    const phone = new FakeAuthenticator();
    const opts = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(token))
      .expect(200);
    await http()
      .post('/v1/auth/passkeys/register')
      .set(bearer(token))
      .send({ challenge_id: opts.body.challenge_id, credential: phone.attest(opts.body.options) })
      .expect(401);

    const portal = new FakeAuthenticator('localhost', BUSINESS_ORIGIN);
    const opts2 = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(token))
      .expect(200);
    const done = await http()
      .post('/v1/auth/passkeys/register')
      .set(bearer(token))
      .send({
        challenge_id: opts2.body.challenge_id,
        credential: portal.attest(opts2.body.options),
      })
      .expect(201);
    const business = done.body.session.access_token as string;

    // The token is spent.
    await http().post('/v1/auth/passkeys/registration-options').set(bearer(token)).expect(401);

    // Audiences never mix.
    await http().get('/v1/organizations').set(bearer(business)).expect(200);
    await http().get('/v1/accounts').set(bearer(business)).expect(403);
    await http().get('/v1/organizations').set(bearer(user.accessToken)).expect(403);

    // Later logins on the portal open BUSINESS sessions, on the phone CUSTOMER ones.
    const again = await login(http, portal);
    await http().get('/v1/organizations').set(bearer(again.body.access_token)).expect(200);
    const phoneLogin = await login(http, user.authenticator);
    await http().get('/v1/organizations').set(bearer(phoneLogin.body.access_token)).expect(403);

    // Refresh keeps the audience.
    const refreshed = await http()
      .post('/v1/auth/refresh')
      .send({ refresh_token: again.body.refresh_token })
      .expect(200);
    await http().get('/v1/organizations').set(bearer(refreshed.body.access_token)).expect(200);

    // The new device is listed with the holder's other passkeys and can be removed.
    const devices = await http().get('/v1/devices').set(bearer(user.accessToken)).expect(200);
    expect(devices.body.devices).toHaveLength(2);
  });

  it('need a recent customer passkey check, and a new code cancels the previous one', async () => {
    const user = await signUpActive(http);
    await ctx.owner.query(
      `UPDATE app.sessions SET authenticated_at = now() - interval '1 hour'
        WHERE user_id = (SELECT user_id FROM app.payment_accounts WHERE id = $1)`,
      [user.accountId],
    );
    const stale = await http()
      .post('/v1/auth/device-links')
      .set(bearer(user.accessToken))
      .expect(403);
    expect(stale.body.error.code).toBe('ADDITIONAL_VERIFICATION_REQUIRED');

    const fresh = await login(http, user.authenticator);
    const first = await http()
      .post('/v1/auth/device-links')
      .set(bearer(fresh.body.access_token))
      .expect(201);
    const second = await http()
      .post('/v1/auth/device-links')
      .set(bearer(fresh.body.access_token))
      .expect(201);
    await http().post('/v1/auth/device-links/redeem').send({ code: first.body.code }).expect(401);
    await http().post('/v1/auth/device-links/redeem').send({ code: second.body.code }).expect(200);
  });

  it('expire, and refuse malformed codes the same way', async () => {
    const user = await signUpActive(http);
    const link = await http()
      .post('/v1/auth/device-links')
      .set(bearer(user.accessToken))
      .expect(201);
    await ctx.owner.query(
      `UPDATE app.device_links SET expires_at = now() - interval '1 second' WHERE id = $1`,
      [link.body.device_link_id],
    );
    const expired = await http()
      .post('/v1/auth/device-links/redeem')
      .send({ code: link.body.code })
      .expect(401);
    const bad = await http()
      .post('/v1/auth/device-links/redeem')
      .send({ code: 'UUUUU-UUUUU' })
      .expect(401);
    expect(expired.body.error.code).toBe(bad.body.error.code);
  });
});

describe('organizations', () => {
  it('open with a SIMULATED business verification, an owner and a business account', async () => {
    const owner = await linkBusiness(http, await signUpActive(http));
    const org = await createOrg(http, owner);
    expect(org).toMatchObject({
      kyb_status: 'VERIFIED',
      kyb_simulation: true,
      my_role: 'OWNER',
      account: { currency: 'XAF' },
    });
    expect(org.account.account_number).toMatch(/^APCM\d{16}$/);

    const ledger = await ctx.owner.query(
      `SELECT la.family FROM app.payment_accounts pa JOIN ledger.ledger_accounts la ON la.id = pa.ledger_account_id
        WHERE pa.id = $1`,
      [org.account.account_id],
    );
    expect(ledger.rows[0].family).toBe('BUSINESS_LIABILITY');

    const balance = await http()
      .get(`/v1/organizations/${org.organization_id}/balance`)
      .set(bearer(owner.businessToken))
      .expect(200);
    expect(balance.body).toMatchObject({
      posted_minor: '0',
      available_minor: '0',
      currency: 'XAF',
    });

    // The business account is not one of the person's own accounts.
    const mine = await http().get('/v1/accounts').set(bearer(owner.accessToken)).expect(200);
    expect(mine.body.accounts).toHaveLength(1);
    const list = await http().get('/v1/organizations').set(bearer(owner.businessToken)).expect(200);
    expect(list.body.organizations).toHaveLength(1);
  });

  it('need a verified person, a unique registration number and an Idempotency-Key', async () => {
    const unverified = await startSignup(http);
    const linked = await linkBusiness(http, unverified);
    const body = {
      legal_name: 'Sans Identité SARL',
      registration_number: registrationNumber(),
      country: 'CM',
      address: 'Bonanjo, Douala',
    };
    const refused = await http()
      .post('/v1/organizations')
      .set(bearer(linked.businessToken))
      .set(idem())
      .send(body)
      .expect(422);
    expect(refused.body.error.code).toBe('IDENTITY_REQUIRED');

    const owner = await linkBusiness(http, await signUpActive(http));
    await http().post('/v1/organizations').set(bearer(owner.businessToken)).send(body).expect(400);
    const key = idem();
    const first = await http()
      .post('/v1/organizations')
      .set(bearer(owner.businessToken))
      .set(key)
      .send(body)
      .expect(201);
    const replay = await http()
      .post('/v1/organizations')
      .set(bearer(owner.businessToken))
      .set(key)
      .send(body)
      .expect(201);
    expect(replay.body.organization_id).toBe(first.body.organization_id);
    const dup = await http()
      .post('/v1/organizations')
      .set(bearer(owner.businessToken))
      .set(idem())
      .send(body)
      .expect(409);
    expect(dup.body.error.code).toBe('CONFLICT');
    await http()
      .post('/v1/organizations')
      .set(bearer(owner.businessToken))
      .set(idem())
      .send({ ...body, registration_number: registrationNumber(), country: 'FR' })
      .expect(400);
  });
});

describe('members, locations and tills', () => {
  async function shop() {
    const owner = await linkBusiness(http, await signUpActive(http));
    const org = await createOrg(http, owner);
    const akwa = await createLocation(http, owner, org.organization_id, 'Akwa');
    const bonamoussadi = await createLocation(http, owner, org.organization_id, 'Bonamoussadi');
    return { owner, orgId: org.organization_id, akwa, bonamoussadi };
  }

  it('a cashier sees its own location only, never the balance or the members', async () => {
    const { owner, orgId, akwa, bonamoussadi } = await shop();
    const cashier = await linkBusiness(http, await signUpActive(http));
    await grant(http, owner, orgId, cashier, 'CASHIER', akwa);

    const org = await http()
      .get(`/v1/organizations/${orgId}`)
      .set(bearer(cashier.businessToken))
      .expect(200);
    expect(org.body.my_role).toBe('CASHIER');
    expect(org.body.account).toBeNull();
    await http()
      .get(`/v1/organizations/${orgId}/balance`)
      .set(bearer(cashier.businessToken))
      .expect(403);
    await http()
      .get(`/v1/organizations/${orgId}/memberships`)
      .set(bearer(cashier.businessToken))
      .expect(403);

    const locs = await http()
      .get(`/v1/organizations/${orgId}/locations`)
      .set(bearer(cashier.businessToken))
      .expect(200);
    expect(locs.body.locations.map((l: { location_id: string }) => l.location_id)).toEqual([akwa]);
    await http()
      .get(`/v1/organizations/${orgId}/locations/${bonamoussadi}/tills`)
      .set(bearer(cashier.businessToken))
      .expect(404);
    await http()
      .post(`/v1/organizations/${orgId}/locations`)
      .set(bearer(cashier.businessToken))
      .send({ name: 'Mine', address: 'Somewhere', city: 'Douala', services: ['SALES'] })
      .expect(403);

    // The owner sees both.
    const all = await http()
      .get(`/v1/organizations/${orgId}/locations`)
      .set(bearer(owner.businessToken))
      .expect(200);
    expect(all.body.locations).toHaveLength(2);
  });

  it('another organization looks exactly like a missing one', async () => {
    const a = await shop();
    const b = await shop();
    for (const path of [
      '',
      '/balance',
      '/locations',
      '/memberships',
      `/locations/${a.akwa}/tills`,
    ]) {
      const other = await http()
        .get(`/v1/organizations/${a.orgId}${path}`)
        .set(bearer(b.owner.businessToken))
        .expect(404);
      const missing = await http()
        .get(
          `/v1/organizations/00000000-0000-4000-8000-000000000000${path.replace(a.akwa, '00000000-0000-4000-8000-000000000001')}`,
        )
        .set(bearer(b.owner.businessToken))
        .expect(404);
      expect(other.body.error.code).toBe(missing.body.error.code);
    }
    // A location of another organization cannot be used for a till or a cashier.
    await http()
      .post(`/v1/organizations/${b.orgId}/locations/${a.akwa}/tills`)
      .set(bearer(b.owner.businessToken))
      .send({ label: 'Caisse 1' })
      .expect(404);
    const someone = await signUpActive(http);
    await grant(http, b.owner, b.orgId, someone, 'CASHIER', a.akwa, 404);
    await http().get('/v1/organizations/not-a-uuid').set(bearer(b.owner.businessToken)).expect(400);

    // Each refusal is a security event for the security team (TC-A03), and tells a probe of a
    // real organization from a mistyped id. The caller never sees the difference.
    const { rows } = await ctx.owner.query<{ object_type: string; exists: boolean; n: number }>(
      `SELECT object_type, (details->>'exists')::boolean AS exists, count(*)::int AS n
         FROM app.audit_events
        WHERE action = 'ORG_ACCESS_REFUSED' AND actor_user_id = (
          SELECT user_id FROM app.organization_memberships WHERE organization_id = $1 LIMIT 1)
        GROUP BY 1, 2 ORDER BY 1, 2`,
      [b.orgId],
    );
    expect(rows).toEqual([
      { object_type: 'merchant_location', exists: true, n: 2 },
      { object_type: 'organization', exists: false, n: 5 },
      { object_type: 'organization', exists: true, n: 5 },
    ]);
  });

  it('tills belong to a location and have unique labels there', async () => {
    const { owner, orgId, akwa } = await shop();
    const till = await http()
      .post(`/v1/organizations/${orgId}/locations/${akwa}/tills`)
      .set(bearer(owner.businessToken))
      .send({ label: 'Caisse 1' })
      .expect(201);
    expect(till.body).toMatchObject({ location_id: akwa, label: 'Caisse 1', status: 'ACTIVE' });
    await http()
      .post(`/v1/organizations/${orgId}/locations/${akwa}/tills`)
      .set(bearer(owner.businessToken))
      .send({ label: 'Caisse 1' })
      .expect(409);
    const list = await http()
      .get(`/v1/organizations/${orgId}/locations/${akwa}/tills`)
      .set(bearer(owner.businessToken))
      .expect(200);
    expect(list.body.tills).toHaveLength(1);
  });

  it('managers add cashiers only; owners any role; one active membership per person', async () => {
    const { owner, orgId, akwa } = await shop();
    const manager = await linkBusiness(http, await signUpActive(http));
    await grant(http, owner, orgId, manager, 'MANAGER');
    const cashier = await signUpActive(http);
    await grant(http, manager, orgId, cashier, 'CASHIER', akwa);
    const other = await signUpActive(http);
    await grant(http, manager, orgId, other, 'MANAGER', undefined, 403);
    await grant(http, manager, orgId, other, 'OWNER', undefined, 403);
    // A cashier needs a location; other roles do not take one.
    await grant(http, owner, orgId, other, 'CASHIER', undefined, 400);
    await grant(http, owner, orgId, other, 'MANAGER', akwa, 400);
    // Already a member.
    await grant(http, owner, orgId, cashier, 'MANAGER', undefined, 409);
    // A number that is not a verified person.
    const res = await http()
      .post(`/v1/organizations/${orgId}/memberships`)
      .set(bearer(owner.businessToken))
      .send({ account_number: 'APCM0000000000000000', role: 'MANAGER' })
      .expect(422);
    expect(res.body.error.code).toBe('BENEFICIARY_UNAVAILABLE');

    const members = await http()
      .get(`/v1/organizations/${orgId}/memberships`)
      .set(bearer(manager.businessToken))
      .expect(200);
    expect(members.body.members.map((m: { role: string }) => m.role)).toEqual([
      'OWNER',
      'MANAGER',
      'CASHIER',
    ]);
    expect(JSON.stringify(members.body)).not.toContain(cashier.accountNumber!);
  });

  it('leaving revokes access at once but keeps the history; the last owner stays', async () => {
    const { owner, orgId, akwa } = await shop();
    const cashier = await linkBusiness(http, await signUpActive(http));
    const granted = await grant(http, owner, orgId, cashier, 'CASHIER', akwa);
    const membershipId = granted.body.membership_id as string;

    await http()
      .delete(`/v1/organizations/${orgId}/memberships/${membershipId}`)
      .set(bearer(owner.businessToken))
      .send({ reason: 'Fin de contrat' })
      .expect(204);
    await http().get(`/v1/organizations/${orgId}`).set(bearer(cashier.businessToken)).expect(404);
    await http()
      .delete(`/v1/organizations/${orgId}/memberships/${membershipId}`)
      .set(bearer(owner.businessToken))
      .send({ reason: 'Again' })
      .expect(404);

    const history = await http()
      .get(`/v1/organizations/${orgId}/memberships?include_revoked=true`)
      .set(bearer(owner.businessToken))
      .expect(200);
    const revoked = history.body.members.find(
      (m: { membership_id: string }) => m.membership_id === membershipId,
    );
    expect(revoked.revoked_at).not.toBeNull();
    const audit = await ctx.owner.query(
      `SELECT action FROM app.audit_events WHERE object_id = $1 ORDER BY id`,
      [membershipId],
    );
    expect(audit.rows.map((r) => r.action)).toEqual(['MEMBERSHIP_GRANTED', 'MEMBERSHIP_REVOKED']);

    // The only owner cannot leave; with a second owner, either may.
    const ownerMembership = history.body.members.find((m: { role: string }) => m.role === 'OWNER');
    const last = await http()
      .delete(`/v1/organizations/${orgId}/memberships/${ownerMembership.membership_id}`)
      .set(bearer(owner.businessToken))
      .send({ reason: 'Departure' })
      .expect(409);
    expect(last.body.error.code).toBe('CONFLICT');
    const second = await linkBusiness(http, await signUpActive(http));
    await grant(http, owner, orgId, second, 'OWNER');
    await http()
      .delete(`/v1/organizations/${orgId}/memberships/${ownerMembership.membership_id}`)
      .set(bearer(owner.businessToken))
      .send({ reason: 'Departure' })
      .expect(204);
    await http().get(`/v1/organizations/${orgId}`).set(bearer(owner.businessToken)).expect(404);

    // A revoked membership row cannot be edited, even by the schema owner.
    await expect(
      ctx.owner.query(`UPDATE app.organization_memberships SET role = 'OWNER' WHERE id = $1`, [
        membershipId,
      ]),
    ).rejects.toThrow(/MEMBERSHIP_REVOKED/);
  });

  it('granting and revoking need a recent passkey check on the portal', async () => {
    const { owner, orgId } = await shop();
    await ctx.owner.query(
      `UPDATE app.sessions SET authenticated_at = now() - interval '1 hour' WHERE audience = 'BUSINESS'
          AND user_id = (SELECT user_id FROM app.payment_accounts WHERE id = $1)`,
      [owner.accountId],
    );
    const someone = await signUpActive(http);
    const res = await grant(http, owner, orgId, someone, 'MANAGER', undefined, 403);
    expect(res.body.error.code).toBe('ADDITIONAL_VERIFICATION_REQUIRED');
    // Reads still work.
    await http().get(`/v1/organizations/${orgId}`).set(bearer(owner.businessToken)).expect(200);
  });
});

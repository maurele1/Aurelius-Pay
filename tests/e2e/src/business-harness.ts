import { randomInt } from 'node:crypto';
import { expect } from 'vitest';
import { FakeAuthenticator } from './fake-authenticator.js';
import { bearer, type Http, type SignedUpUser } from './harness.js';
import { idem } from './payments-harness.js';

export const BUSINESS_ORIGIN = 'http://localhost:3001';

export interface BusinessUser extends SignedUpUser {
  businessToken: string;
  businessAuthenticator: FakeAuthenticator;
}

/**
 * The device-link flow: the customer app (recent session) shows a code, the portal redeems it and
 * registers its own passkey, which opens a BUSINESS session.
 */
export async function linkBusiness(http: Http, user: SignedUpUser): Promise<BusinessUser> {
  const link = await http().post('/v1/auth/device-links').set(bearer(user.accessToken)).expect(201);
  const redeemed = await http()
    .post('/v1/auth/device-links/redeem')
    .send({ code: link.body.code })
    .expect(200);
  const token = redeemed.body.link_token as string;
  const authenticator = new FakeAuthenticator('localhost', BUSINESS_ORIGIN);
  const opts = await http()
    .post('/v1/auth/passkeys/registration-options')
    .set(bearer(token))
    .expect(200);
  const done = await http()
    .post('/v1/auth/passkeys/register')
    .set(bearer(token))
    .send({
      challenge_id: opts.body.challenge_id,
      credential: authenticator.attest(opts.body.options),
    })
    .expect(201);
  return {
    ...user,
    businessToken: done.body.session.access_token as string,
    businessAuthenticator: authenticator,
  };
}

/** Unique per test run: the registration number is unique per country. */
export const registrationNumber = () => `RC/DLA/2026/B/${randomInt(1e9)}`;

export async function createOrg(http: Http, owner: BusinessUser, name = 'Boutique Test SARL') {
  const res = await http()
    .post('/v1/organizations')
    .set(bearer(owner.businessToken))
    .set(idem())
    .send({
      legal_name: name,
      registration_number: registrationNumber(),
      country: 'CM',
      address: 'Rue de la Joie, Akwa, Douala',
    })
    .expect(201);
  expect(res.body.status).toBe('ACTIVE');
  return res.body as {
    organization_id: string;
    account: { account_id: string; account_number: string };
  };
}

export async function createLocation(http: Http, user: BusinessUser, orgId: string, name = 'Akwa') {
  const res = await http()
    .post(`/v1/organizations/${orgId}/locations`)
    .set(bearer(user.businessToken))
    .send({ name, address: 'Boulevard de la Liberté', city: 'Douala', services: ['SALES'] })
    .expect(201);
  return res.body.location_id as string;
}

export async function grant(
  http: Http,
  actor: BusinessUser,
  orgId: string,
  member: SignedUpUser,
  role: 'OWNER' | 'MANAGER' | 'CASHIER' | 'PAYROLL_PREPARER' | 'PAYROLL_APPROVER',
  locationId?: string,
  status = 201,
) {
  return http()
    .post(`/v1/organizations/${orgId}/memberships`)
    .set(bearer(actor.businessToken))
    .send({
      account_number: member.accountNumber,
      role,
      ...(locationId ? { location_id: locationId } : {}),
    })
    .expect(status);
}

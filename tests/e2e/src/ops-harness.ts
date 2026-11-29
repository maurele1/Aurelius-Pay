import type pg from 'pg';
import { expect } from 'vitest';
import { bootstrapAccessAdmins } from '../../../services/api/src/operations/bootstrap.js';
import { FakeAuthenticator } from './fake-authenticator.js';
import { bearer, type Http } from './harness.js';

export const OPS_ORIGIN = 'http://localhost:3002';

export interface StaffUser {
  userId: string;
  authenticator: FakeAuthenticator;
  accessToken: string;
  refreshToken: string;
}

/** The portal's first visit: the one-time code, then this computer's own passkey. */
export async function enroll(http: Http, code: string): Promise<StaffUser> {
  const redeemed = await http().post('/v1/auth/device-links/redeem').send({ code }).expect(200);
  const token = redeemed.body.link_token as string;
  const authenticator = new FakeAuthenticator('localhost', OPS_ORIGIN);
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
  const me = await http()
    .get('/v1/ops/me')
    .set(bearer(done.body.session.access_token as string))
    .expect(200);
  return {
    userId: me.body.staff_user_id as string,
    authenticator,
    accessToken: done.body.session.access_token as string,
    refreshToken: done.body.session.refresh_token as string,
  };
}

/** The bootstrap command's two administrators, enrolled on the portal. */
export async function bootstrapAdmins(http: Http, owner: pg.Pool): Promise<[StaffUser, StaffUser]> {
  const client = await owner.connect();
  try {
    const codes = await bootstrapAccessAdmins(client, 'test', ['Admin Une', 'Admin Deux']);
    return [await enroll(http, codes[0]!.code), await enroll(http, codes[1]!.code)];
  } finally {
    client.release();
  }
}

export function opsRequest(http: Http, staff: StaffUser, body: Record<string, unknown>) {
  return http().post('/v1/ops/requests').set(bearer(staff.accessToken)).send(body);
}

export function decide(
  http: Http,
  staff: StaffUser,
  requestId: string,
  decision: 'APPROVE' | 'REJECT' = 'APPROVE',
) {
  return http()
    .post(`/v1/ops/requests/${requestId}/decisions`)
    .set(bearer(staff.accessToken))
    .send({ decision });
}

/** An enrollment prepared by one administrator and approved by the other, then the portal visit. */
export async function enrollStaff(
  http: Http,
  [a, b]: [StaffUser, StaffUser],
  roles: string[],
  extra: Record<string, unknown> = {},
): Promise<StaffUser> {
  const created = await opsRequest(http, a, {
    kind: 'STAFF_ENROLLMENT',
    reason: 'Nouvelle recrue',
    display_name: `Agent ${roles.join(' ')}`,
    roles,
    ...extra,
  });
  expect(created.status).toBe(201);
  const approved = await decide(http, b, created.body.request_id as string);
  expect(approved.status).toBe(201);
  return enroll(http, approved.body.enrollment_code as string);
}

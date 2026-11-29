import { describe, expect, it } from 'vitest';
import { bearer, signUpActive, startSignup, useApi } from './harness.js';

const { http } = useApi();

const PROTECTED: Array<['get' | 'post' | 'delete', string]> = [
  ['get', '/v1/accounts'],
  ['get', '/v1/accounts/00000000-0000-4000-8000-000000000000'],
  ['get', '/v1/accounts/00000000-0000-4000-8000-000000000000/balance'],
  ['get', '/v1/devices'],
  ['delete', '/v1/devices/00000000-0000-4000-8000-000000000000'],
  ['post', '/v1/security/pin'],
  ['post', '/v1/security/pin/change'],
  ['post', '/v1/security/backup-codes'],
  ['post', '/v1/auth/logout'],
  ['post', '/v1/auth/passkeys/registration-options'],
  ['post', '/v1/auth/passkeys/register'],
  ['post', '/v1/registrations/00000000-0000-4000-8000-000000000000/identity'],
  ['get', '/v1/registrations/00000000-0000-4000-8000-000000000000/status'],
];

describe('permissions (spec ch. 4)', () => {
  it.each(PROTECTED)('%s %s requires authentication', async (method, path) => {
    const res = await http()[method](path).expect(401);
    expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
  });

  it.each(PROTECTED)('%s %s rejects a forged token', async (method, path) => {
    await http()
      [method](path)
      .set(bearer(`apacc_${'A'.repeat(43)}`))
      .expect(401);
  });

  it("a holder cannot read another holder's account, balance or registration", async () => {
    const a = await signUpActive(http);
    const b = await signUpActive(http);
    const forA = (path: string) => http().get(path).set(bearer(a.accessToken));

    const account = await forA(`/v1/accounts/${b.accountId}`).expect(404);
    const missing = await forA('/v1/accounts/00000000-0000-4000-8000-000000000000').expect(404);
    expect(account.body.error.code).toBe(missing.body.error.code); // no existence leak
    await forA(`/v1/accounts/${b.accountId}/balance`).expect(404);
    await forA(`/v1/registrations/${b.registrationId}/status`).expect(404);
    const list = await forA('/v1/accounts').expect(200);
    expect(list.body.accounts.map((x: { id: string }) => x.id)).toEqual([a.accountId]);
  });

  it('a signup token only opens the signup steps, not the account', async () => {
    const user = await startSignup(http);
    const res = await http().get('/v1/accounts').set(bearer(user.registrationToken)).expect(403);
    expect(res.body.error.code).toBe('PERMISSION_DENIED');
    await http()
      .post('/v1/security/pin')
      .set(bearer(user.registrationToken))
      .send({ pin: '483920', pin_confirmation: '483920' })
      .expect(403);
  });

  it('a refresh token is not accepted as a bearer token', async () => {
    const user = await signUpActive(http);
    await http().get('/v1/accounts').set(bearer(user.refreshToken)).expect(401);
  });

  it('unknown routes return the standard error envelope', async () => {
    const res = await http().get('/v1/nope').expect(404);
    expect(res.body).toEqual({
      error: { code: 'NOT_FOUND', message: 'Not found', correlation_id: expect.any(String) },
    });
  });

  it('malformed ids are a validation error, not a server error', async () => {
    const a = await signUpActive(http);
    const res = await http().get('/v1/accounts/not-a-uuid').set(bearer(a.accessToken)).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });
});

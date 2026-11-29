import { describe, expect, it } from 'vitest';
import { FakeAuthenticator } from './fake-authenticator.js';
import { bearer, login, signUpActive, useApi } from './harness.js';

const { http } = useApi();

describe('sessions and devices (spec ch. 6)', () => {
  it('refresh rotates both tokens and retires the old ones', async () => {
    const user = await signUpActive(http);
    const r1 = await http()
      .post('/v1/auth/refresh')
      .send({ refresh_token: user.refreshToken })
      .expect(200);
    expect(r1.body.refresh_token).not.toBe(user.refreshToken);
    await http().get('/v1/accounts').set(bearer(user.accessToken)).expect(401);
    await http()
      .get('/v1/accounts')
      .set(bearer(r1.body.access_token as string))
      .expect(200);
  });

  it('reusing an old refresh token revokes the whole session family', async () => {
    const user = await signUpActive(http);
    const r1 = await http()
      .post('/v1/auth/refresh')
      .send({ refresh_token: user.refreshToken })
      .expect(200);
    // An attacker replays the stolen, already-rotated token:
    await http().post('/v1/auth/refresh').send({ refresh_token: user.refreshToken }).expect(401);
    // The legitimate holder's newer tokens are now revoked too.
    await http()
      .get('/v1/accounts')
      .set(bearer(r1.body.access_token as string))
      .expect(401);
    await http()
      .post('/v1/auth/refresh')
      .send({ refresh_token: r1.body.refresh_token })
      .expect(401);
  });

  it('logout revokes the session', async () => {
    const user = await signUpActive(http);
    await http().post('/v1/auth/logout').set(bearer(user.accessToken)).expect(204);
    await http().get('/v1/accounts').set(bearer(user.accessToken)).expect(401);
    await http().post('/v1/auth/refresh').send({ refresh_token: user.refreshToken }).expect(401);
  });

  it('lists devices and revokes one with its sessions; the last passkey cannot be removed', async () => {
    const user = await signUpActive(http);
    const second = new FakeAuthenticator();
    const opts = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(user.accessToken))
      .expect(200);
    await http()
      .post('/v1/auth/passkeys/register')
      .set(bearer(user.accessToken))
      .send({ challenge_id: opts.body.challenge_id, credential: second.attest(opts.body.options) })
      .expect(201);
    const secondSession = await login(http, second, 200);

    const list = await http().get('/v1/devices').set(bearer(user.accessToken)).expect(200);
    expect(list.body.devices).toHaveLength(2);
    const other = list.body.devices.find((d: { current: boolean }) => !d.current);

    await http().delete(`/v1/devices/${other.id}`).set(bearer(user.accessToken)).expect(204);
    await http()
      .get('/v1/accounts')
      .set(bearer(secondSession.body.access_token as string))
      .expect(401);
    await login(http, second, 401);

    const current = list.body.devices.find((d: { current: boolean }) => d.current);
    const last = await http()
      .delete(`/v1/devices/${current.id}`)
      .set(bearer(user.accessToken))
      .expect(409);
    expect(last.body.error.code).toBe('CONFLICT');
  });

  it("cannot see or revoke another holder's device", async () => {
    const a = await signUpActive(http);
    const b = await signUpActive(http);
    const bDevices = await http().get('/v1/devices').set(bearer(b.accessToken)).expect(200);
    await http()
      .delete(`/v1/devices/${bDevices.body.devices[0].id}`)
      .set(bearer(a.accessToken))
      .expect(404);
  });
});

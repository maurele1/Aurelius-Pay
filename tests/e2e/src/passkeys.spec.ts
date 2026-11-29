import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FakeAuthenticator } from './fake-authenticator.js';
import { bearer, login, signUpActive, startSignup, useApi } from './harness.js';

const { ctx, http } = useApi();

describe('passkey login (spec ch. 6)', () => {
  it('logs in with a registered passkey and gets a working session', async () => {
    const user = await signUpActive(http);
    const res = await login(http, user.authenticator, 200);
    await http()
      .get('/v1/accounts')
      .set(bearer(res.body.access_token as string))
      .expect(200);
  });

  it('a challenge is single-use: replaying the same assertion fails', async () => {
    const user = await signUpActive(http);
    const opts = await http().post('/v1/auth/passkeys/login-options').expect(200);
    const credential = user.authenticator.assert(opts.body.options);
    await http()
      .post('/v1/auth/passkeys/login')
      .send({ challenge_id: opts.body.challenge_id, credential })
      .expect(200);
    const replay = await http()
      .post('/v1/auth/passkeys/login')
      .send({ challenge_id: opts.body.challenge_id, credential })
      .expect(401);
    expect(replay.body.error.code).toBe('AUTHENTICATION_REQUIRED');
  });

  it('a failed attempt also burns the challenge', async () => {
    const user = await signUpActive(http);
    const opts = await http().post('/v1/auth/passkeys/login-options').expect(200);
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    await http()
      .post('/v1/auth/passkeys/login')
      .send({
        challenge_id: opts.body.challenge_id,
        credential: user.authenticator.assert(opts.body.options, { key: privateKey }),
      })
      .expect(401);
    await http()
      .post('/v1/auth/passkeys/login')
      .send({
        challenge_id: opts.body.challenge_id,
        credential: user.authenticator.assert(opts.body.options),
      })
      .expect(401);
  });

  it('rejects a signature from another key, a wrong origin, and an unknown passkey', async () => {
    const user = await signUpActive(http);
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });

    let opts = await http().post('/v1/auth/passkeys/login-options').expect(200);
    await http()
      .post('/v1/auth/passkeys/login')
      .send({
        challenge_id: opts.body.challenge_id,
        credential: user.authenticator.assert(opts.body.options, { key: privateKey }),
      })
      .expect(401);

    opts = await http().post('/v1/auth/passkeys/login-options').expect(200);
    await http()
      .post('/v1/auth/passkeys/login')
      .send({
        challenge_id: opts.body.challenge_id,
        credential: user.authenticator.assert(opts.body.options, {
          origin: 'https://evil.example',
        }),
      })
      .expect(401);

    opts = await http().post('/v1/auth/passkeys/login-options').expect(200);
    await http()
      .post('/v1/auth/passkeys/login')
      .send({
        challenge_id: opts.body.challenge_id,
        credential: new FakeAuthenticator().assert(opts.body.options),
      })
      .expect(401);
  });

  it('rejects an expired challenge', async () => {
    const user = await signUpActive(http);
    const opts = await http().post('/v1/auth/passkeys/login-options').expect(200);
    await ctx.owner.query(
      "UPDATE app.webauthn_challenges SET expires_at = now() - interval '1 second' WHERE id = $1",
      [opts.body.challenge_id],
    );
    await http()
      .post('/v1/auth/passkeys/login')
      .send({
        challenge_id: opts.body.challenge_id,
        credential: user.authenticator.assert(opts.body.options),
      })
      .expect(401);
  });

  it('a registration challenge issued to one signup cannot be used by another', async () => {
    const a = await http()
      .post('/v1/registrations')
      .send({ language: 'fr', country: 'CM', terms_version: '2026-11-draft' })
      .expect(201);
    const b = await http()
      .post('/v1/registrations')
      .send({ language: 'fr', country: 'CM', terms_version: '2026-11-draft' })
      .expect(201);
    const optsA = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(a.body.registration_token as string))
      .expect(200);
    await http()
      .post('/v1/auth/passkeys/register')
      .set(bearer(b.body.registration_token as string))
      .send({
        challenge_id: optsA.body.challenge_id,
        credential: new FakeAuthenticator().attest(optsA.body.options),
      })
      .expect(401);
  });

  it('a registration from a wrong origin is rejected', async () => {
    const reg = await http()
      .post('/v1/registrations')
      .send({ language: 'fr', country: 'CM', terms_version: '2026-11-draft' })
      .expect(201);
    const opts = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(reg.body.registration_token as string))
      .expect(200);
    await http()
      .post('/v1/auth/passkeys/register')
      .set(bearer(reg.body.registration_token as string))
      .send({
        challenge_id: opts.body.challenge_id,
        credential: new FakeAuthenticator().attest(opts.body.options, {
          origin: 'https://evil.example',
        }),
      })
      .expect(401);
  });

  it('adding a second passkey needs a recent passkey check', async () => {
    const user = await startSignup(http);
    const opts = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(user.accessToken))
      .expect(200);
    const second = new FakeAuthenticator();
    await http()
      .post('/v1/auth/passkeys/register')
      .set(bearer(user.accessToken))
      .send({
        challenge_id: opts.body.challenge_id,
        credential: second.attest(opts.body.options),
        device_name: 'Tablette',
      })
      .expect(201);
    await login(http, second, 200);

    await ctx.owner.query(
      "UPDATE app.sessions SET authenticated_at = now() - interval '1 hour' WHERE family_id = (SELECT family_id FROM app.sessions WHERE access_hash = encode(sha256($1::bytea), 'hex'))",
      [user.accessToken],
    );
    const stale = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(user.accessToken))
      .expect(403);
    expect(stale.body.error.code).toBe('ADDITIONAL_VERIFICATION_REQUIRED');
  });
});

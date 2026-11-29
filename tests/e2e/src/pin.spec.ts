import { describe, expect, it, vi } from 'vitest';
import { bearer, GOOD_PIN, signUpActive, startSignup, useApi } from './harness.js';

const { ctx, http } = useApi();

const change = (
  http: ReturnType<typeof useApi>['http'],
  token: string,
  current: string,
  next = '205847',
) =>
  http()
    .post('/v1/security/pin/change')
    .set(bearer(token))
    .send({ current_pin: current, new_pin: next, new_pin_confirmation: next });

describe('payment PIN (spec ch. 6)', () => {
  it.each(['123456', '111111', '121212', '159753'])('refuses the trivial PIN %s', async (pin) => {
    const user = await startSignup(http);
    const res = await http()
      .post('/v1/security/pin')
      .set(bearer(user.accessToken))
      .send({ pin, pin_confirmation: pin })
      .expect(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(res.body)).not.toContain(pin);
  });

  it('refuses two different entries', async () => {
    const user = await startSignup(http);
    await http()
      .post('/v1/security/pin')
      .set(bearer(user.accessToken))
      .send({ pin: '483920', pin_confirmation: '483921' })
      .expect(400);
  });

  it('a second PIN creation is refused; changing requires the current PIN', async () => {
    const user = await signUpActive(http);
    await http()
      .post('/v1/security/pin')
      .set(bearer(user.accessToken))
      .send({ pin: '918273', pin_confirmation: '918273' })
      .expect(409);
    const bad = await change(http, user.accessToken, '000001').expect(422);
    expect(bad.body.error.code).toBe('PIN_INVALID');
    await change(http, user.accessToken, GOOD_PIN).expect(200);
    await change(http, user.accessToken, '205847', '918273').expect(200);
  });

  it('stores only an argon2id verifier, and the PIN never appears in the database', async () => {
    const user = await signUpActive(http, '730291');
    const { rows } = await ctx.owner.query(
      `SELECT v.verifier FROM app.pin_verifiers v
         JOIN app.payment_accounts pa ON pa.user_id = v.user_id WHERE pa.id = $1`,
      [user.accountId],
    );
    expect(rows[0].verifier).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    const dump = await ctx.owner.query(
      `SELECT string_agg(t::text, ' ') AS all FROM (
         SELECT row_to_json(x)::text AS t FROM app.pin_verifiers x
         UNION ALL SELECT row_to_json(x)::text FROM app.audit_events x
         UNION ALL SELECT row_to_json(x)::text FROM app.users x) s`,
    );
    expect(dump.rows[0].all as string).not.toContain('730291');
  });

  it('the PIN never appears in the logs, even when a request fails', async () => {
    const written: string[] = [];
    const capture = (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    };
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    try {
      const user = await signUpActive(http, '640319');
      await change(http, user.accessToken, '640318').expect(422);
      await change(http, user.accessToken, '640319', '111111').expect(400);
      await http()
        .post('/v1/security/pin')
        .set(bearer(user.accessToken))
        .set('Content-Type', 'application/json')
        .send('{"pin":"640319",')
        .expect(400);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    expect(written.join('')).not.toContain('640319');
  });

  it('escalating lockout after 5 failures, not reset by changing IP', async () => {
    const user = await signUpActive(http);
    for (let i = 1; i <= 4; i++) {
      await change(http, user.accessToken, '000001')
        .set('X-Forwarded-For', `10.0.0.${i}`)
        .expect(422);
    }
    const fifth = await change(http, user.accessToken, '000001')
      .set('X-Forwarded-For', '10.9.9.9')
      .expect(422);
    expect(fifth.body.error.code).toBe('PIN_INVALID');
    // Now locked: even the correct PIN, from a new IP, is refused until the delay passes.
    const locked = await change(http, user.accessToken, GOOD_PIN)
      .set('X-Forwarded-For', '192.0.2.1')
      .expect(429);
    expect(locked.body.error.code).toBe('PIN_RATE_LIMITED');
    expect(locked.body.error.details.retry_at).toBeTruthy();
  });

  it('is blocked after 10 failures until account recovery', async () => {
    const user = await signUpActive(http);
    await ctx.owner.query(
      `UPDATE app.pin_verifiers SET failed_attempts = 9, locked_until = NULL
        WHERE user_id = (SELECT user_id FROM app.payment_accounts WHERE id = $1)`,
      [user.accountId],
    );
    await change(http, user.accessToken, '000001').expect(422);
    const blocked = await change(http, user.accessToken, GOOD_PIN).expect(429);
    expect(blocked.body.error.details).toMatchObject({ blocked: true });
  });

  it('parallel wrong guesses cannot get past the counter', async () => {
    const user = await signUpActive(http);
    await Promise.all(Array.from({ length: 8 }, () => change(http, user.accessToken, '000001')));
    const { rows } = await ctx.owner.query(
      `SELECT failed_attempts FROM app.pin_verifiers
        WHERE user_id = (SELECT user_id FROM app.payment_accounts WHERE id = $1)`,
      [user.accountId],
    );
    // Each attempt is counted, or refused outright once locked; never silently lost.
    expect(rows[0].failed_attempts).toBeGreaterThanOrEqual(5);
  });

  it('PIN change needs a recent passkey check', async () => {
    const user = await signUpActive(http);
    await ctx.owner.query(
      `UPDATE app.sessions SET authenticated_at = now() - interval '1 hour'
        WHERE user_id = (SELECT user_id FROM app.payment_accounts WHERE id = $1)`,
      [user.accountId],
    );
    const res = await change(http, user.accessToken, GOOD_PIN).expect(403);
    expect(res.body.error.code).toBe('ADDITIONAL_VERIFICATION_REQUIRED');
  });
});

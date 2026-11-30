import { describe, expect, it } from 'vitest';
import { bearer, GOOD_PIN, signUpActive, useApi } from './harness.js';

/**
 * Phase 9 security review (docs/security-review.md): the holder is told of sensitive changes
 * (H-1), public endpoints are rate limited (H-2), and answers are never cached (M-1).
 */
const { ctx, http } = useApi();
// A second API with a low limit. Other test files share the database (and so the counts): its
// clients give their own addresses.
const limited = useApi({ PUBLIC_RATE_LIMIT_PER_MINUTE: '3', TRUST_PROXY_HOPS: '1' }).http;
const from = (n: number) => ({ 'X-Forwarded-For': `203.0.113.${n}` });

const notices = async (userId: string) =>
  (
    await ctx.owner.query<{ payload: Record<string, string> }>(
      `SELECT payload FROM app.outbox_events
        WHERE topic = 'security.notice' AND aggregate_id = $1 ORDER BY id`,
      [userId],
    )
  ).rows.map((r) => r.payload);

const userIdOf = async (accountNumber: string) =>
  (
    await ctx.owner.query<{ user_id: string }>(
      'SELECT user_id FROM app.payment_accounts WHERE account_number = $1',
      [accountNumber],
    )
  ).rows[0]!.user_id;

describe('security notices to the holder (H-1)', () => {
  it('a PIN change, a lock and a recovery request each notify, with a code only', async () => {
    const user = await signUpActive(http);
    const userId = await userIdOf(user.accountNumber!);
    const before = (await notices(userId)).map((n) => n['notice']);
    expect(before).not.toContain('PIN_CHANGED'); // signing up is not a change

    await http()
      .post('/v1/security/pin/change')
      .set(bearer(user.accessToken))
      .send({ current_pin: GOOD_PIN, new_pin: '602817', new_pin_confirmation: '602817' })
      .expect(200);
    for (let i = 0; i < 5; i++) {
      await http()
        .post('/v1/security/pin/change')
        .set(bearer(user.accessToken))
        .send({ current_pin: '000001', new_pin: '205847', new_pin_confirmation: '205847' });
    }
    await http()
      .post('/v1/recovery-cases')
      .send({ account_number: user.accountNumber })
      .expect(201);

    const all = await notices(userId);
    const codes = all.map((n) => n['notice']);
    expect(codes).toEqual(
      expect.arrayContaining(['PIN_CHANGED', 'PIN_LOCKED', 'RECOVERY_REQUESTED']),
    );
    // Nothing a locked screen should not show: no PIN, no secret, no amount, no name.
    for (const n of all) expect(Object.keys(n).sort()).toEqual(['at', 'notice', 'user_id']);
  });
});

describe('public rate limits (H-2)', () => {
  it('a client gets RATE_LIMITED after the limit on one public endpoint, not on the others', async () => {
    const options = () => limited().post('/v1/auth/passkeys/login-options').set(from(1)).send({});
    for (let i = 0; i < 3; i++) await options().expect(200);
    const refused = await options().expect(429);
    expect(refused.body.error.code).toBe('RATE_LIMITED');
    // Another endpoint has its own count; the health probe is never counted.
    await limited()
      .post('/v1/auth/refresh')
      .set(from(1))
      .send({ refresh_token: 'nope' })
      .expect(401);
    for (let i = 0; i < 5; i++) await limited().get('/v1/health').set(from(1)).expect(200);
    // Another client is not affected.
    await limited().post('/v1/auth/passkeys/login-options').set(from(2)).send({}).expect(200);
  });

  it('identity-review recoveries are limited per account number, existing or not', async () => {
    const user = await signUpActive(http);
    const open = (n: number, number: string) =>
      limited().post('/v1/recovery-cases').set(from(n)).send({ account_number: number });
    // One client address per call: only the per-number count is at work.
    for (let i = 0; i < 3; i++) await open(10 + i, user.accountNumber!).expect(201);
    const refused = await open(20, user.accountNumber!).expect(429);
    expect(refused.body.error.code).toBe('RATE_LIMITED');
    // Same answer for a number that does not exist.
    const ghost = `APCM${String(Date.now()).padStart(16, '0').slice(-16)}`;
    for (let i = 0; i < 3; i++) await open(30 + i, ghost).expect(201);
    await open(40, ghost).expect(429);
  });
});

describe('response headers (M-1)', () => {
  it('no answer is cached or sniffed', async () => {
    const res = await http().get('/v1/health').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toMatch(/max-age=/);
  });
});

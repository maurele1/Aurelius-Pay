import { describe, expect, it } from 'vitest';
import { PinService } from '../../../services/api/src/access/pin.service.js';
import { bearer, GOOD_PIN, PEPPER, signUpActive, useApi } from './harness.js';

// Findings L-4 (pepper rotation) and L-5 (one-transaction PIN change), docs/security-review.md.
const NEW_PEPPER = Buffer.alloc(32, 13).toString('base64'); // test-only

const before = useApi();
const rotating = useApi({
  PIN_PEPPER: NEW_PEPPER,
  PIN_PEPPER_VERSION: '2',
  PIN_PEPPER_PREVIOUS: PEPPER,
  PIN_PEPPER_PREVIOUS_VERSION: '1',
});
const after = useApi({ PIN_PEPPER: NEW_PEPPER, PIN_PEPPER_VERSION: '2' });

const verifierOf = async (accountId: string) => {
  const { rows } = await before.ctx.owner.query<{
    user_id: string;
    verifier: string;
    pepper_version: number;
    version: number;
    failed_attempts: number;
  }>(
    `SELECT v.user_id, v.verifier, v.pepper_version, v.version, v.failed_attempts
       FROM app.pin_verifiers v JOIN app.payment_accounts pa ON pa.user_id = v.user_id
      WHERE pa.id = $1`,
    [accountId],
  );
  return rows[0]!;
};

const change = (http: typeof before.http, token: string, current: string, next: string) =>
  http()
    .post('/v1/security/pin/change')
    .set(bearer(token))
    .send({ current_pin: current, new_pin: next, new_pin_confirmation: next });

describe('PIN pepper rotation (L-4)', () => {
  it('a PIN made with the previous pepper still works, and is re-derived on first use', async () => {
    const user = await signUpActive(before.http);
    const old = await verifierOf(user.accountId!);
    expect(old.pepper_version).toBe(1);

    const pins = rotating.ctx.app.get(PinService);
    await expect(pins.verify(old.user_id, '000001', null)).rejects.toMatchObject({
      code: 'PIN_INVALID',
    });
    expect(await pins.verify(old.user_id, GOOD_PIN, null)).toBe(old.version);

    const now = await verifierOf(user.accountId!);
    expect(now.pepper_version).toBe(2);
    expect(now.verifier).not.toBe(old.verifier);
    // Same PIN: payment proofs bound to the verifier version stay valid.
    expect(now.version).toBe(old.version);
    expect(now.failed_attempts).toBe(0);

    // Once re-derived, the previous pepper is no longer needed.
    expect(await after.ctx.app.get(PinService).verify(old.user_id, GOOD_PIN, null)).toBe(
      old.version,
    );
  });

  it('without the previous pepper, an old PIN fails closed and is not counted', async () => {
    const user = await signUpActive(before.http);
    const old = await verifierOf(user.accountId!);
    await expect(after.ctx.app.get(PinService).verify(old.user_id, GOOD_PIN, null)).rejects.toThrow(
      /pepper version 1 is not configured/,
    );
    expect((await verifierOf(user.accountId!)).failed_attempts).toBe(0);
  });

  it('backup codes made with the previous pepper still work during the rotation', async () => {
    const user = await signUpActive(before.http);
    await rotating
      .http()
      .post('/v1/recovery-cases')
      .send({ account_number: user.accountNumber, backup_code: user.backupCodes![0] })
      .expect(201);
  });
});

describe('voluntary PIN change (L-5)', () => {
  it('two changes at once with the same current PIN: only one passes', async () => {
    const user = await signUpActive(before.http);
    const results = await Promise.all([
      change(before.http, user.accessToken, GOOD_PIN, '205847'),
      change(before.http, user.accessToken, GOOD_PIN, '918273'),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 422]);
    expect(results.find((r) => r.status === 422)!.body.error.code).toBe('PIN_INVALID');
    const winner = results[0]!.status === 200 ? '205847' : '918273';
    await change(before.http, user.accessToken, winner, '730291').expect(200);
  });
});

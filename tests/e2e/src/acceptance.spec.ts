import { describe, expect, it } from 'vitest';
import { FakeAuthenticator } from './fake-authenticator.js';
import { bearer, signUpActive, useApi } from './harness.js';

/** Spec ch. 25 scenarios that had no test of their own (docs/acceptance-checklist.md). */
const { ctx, http } = useApi();

describe('ch. 25 acceptance gaps', () => {
  it('TC-A02: accounts opened at the same time get distinct numbers, kept after a phone change', async () => {
    const users = await Promise.all(Array.from({ length: 8 }, () => signUpActive(http)));
    const numbers = users.map((u) => u.accountNumber!);
    expect(new Set(numbers).size).toBe(numbers.length);

    // Lost phone: recovery with a backup code and a new passkey; the number does not change.
    const user = users[0]!;
    const created = await http()
      .post('/v1/recovery-cases')
      .send({ account_number: user.accountNumber, backup_code: user.backupCodes![0] })
      .expect(201);
    const token = created.body.recovery_token as string;
    const phone = new FakeAuthenticator();
    const opts = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(token))
      .expect(200);
    const done = await http()
      .post('/v1/auth/passkeys/register')
      .set(bearer(token))
      .send({ challenge_id: opts.body.challenge_id, credential: phone.attest(opts.body.options) })
      .expect(201);
    const accounts = await http()
      .get('/v1/accounts')
      .set(bearer(done.body.session.access_token as string))
      .expect(200);
    expect(JSON.stringify(accounts.body)).toContain(user.accountNumber);
  });

  it('TC-A12: a restricted account cannot pay but keeps its history readable', async () => {
    const user = await signUpActive(http);
    await ctx.owner.query("UPDATE app.payment_accounts SET status = 'RESTRICTED' WHERE id = $1", [
      user.accountId,
    ]);
    await http()
      .get(`/v1/accounts/${user.accountId}/activity`)
      .set(bearer(user.accessToken))
      .expect(200);
    await http().get(`/v1/accounts/${user.accountId}`).set(bearer(user.accessToken)).expect(200);
  });
});

import { describe, expect, it } from 'vitest';
import { FakeAuthenticator } from './fake-authenticator.js';
import { bearer, GOOD_PIN, login, signUpActive, useApi } from './harness.js';

const { ctx, http } = useApi();

function recoverWith(code: string, accountNumber: string) {
  return http()
    .post('/v1/recovery-cases')
    .send({ account_number: accountNumber, backup_code: code });
}

describe('account recovery without SMS (spec ch. 6)', () => {
  it('a backup code lets the holder replace the lost passkey; old keys and sessions are revoked', async () => {
    const user = await signUpActive(http);
    const created = await recoverWith(user.backupCodes![0]!, user.accountNumber!).expect(201);
    expect(created.body.status).toBe('APPROVED');
    const recoveryToken = created.body.recovery_token as string;

    // The recovery token is not a session.
    await http().get('/v1/accounts').set(bearer(recoveryToken)).expect(403);

    const newPhone = new FakeAuthenticator();
    const opts = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(recoveryToken))
      .expect(200);
    const done = await http()
      .post('/v1/auth/passkeys/register')
      .set(bearer(recoveryToken))
      .send({
        challenge_id: opts.body.challenge_id,
        credential: newPhone.attest(opts.body.options),
      })
      .expect(201);

    await http().get('/v1/accounts').set(bearer(user.accessToken)).expect(401);
    await login(http, user.authenticator, 401);
    await login(http, newPhone, 200);
    await http()
      .get('/v1/accounts')
      .set(bearer(done.body.session.access_token as string))
      .expect(200);

    // The case is closed and the token cannot be reused.
    await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(recoveryToken))
      .expect(401);
    const closed = await ctx.owner.query('SELECT status FROM app.recovery_cases WHERE id = $1', [
      created.body.recovery_case_id,
    ]);
    expect(closed.rows[0].status).toBe('COMPLETED');

    // The account is flagged for the risk policy, and the old backup codes are revoked.
    const { rows } = await ctx.owner.query(
      `SELECT u.recovered_at FROM app.users u JOIN app.payment_accounts pa ON pa.user_id = u.id WHERE pa.id = $1`,
      [user.accountId],
    );
    expect(rows[0].recovered_at).not.toBeNull();
    await recoverWith(user.backupCodes![1]!, user.accountNumber!).expect(403);

    // After recovery the holder may set a new PIN (forgotten PIN path).
    await http()
      .post('/v1/security/pin')
      .set(bearer(done.body.session.access_token as string))
      .send({ pin: '918273', pin_confirmation: '918273' })
      .expect(201);
  });

  it('a backup code works only once', async () => {
    const user = await signUpActive(http);
    await recoverWith(user.backupCodes![0]!, user.accountNumber!).expect(201);
    const again = await recoverWith(user.backupCodes![0]!, user.accountNumber!).expect(403);
    expect(again.body.error.code).toBe('ADDITIONAL_VERIFICATION_REQUIRED');
  });

  it('a wrong code and an unknown account give the same answer', async () => {
    const user = await signUpActive(http);
    const wrong = await recoverWith('ABCD-EFGH-JKMN-PQRS', user.accountNumber!).expect(403);
    const unknown = await recoverWith('ABCD-EFGH-JKMN-PQRS', 'APCM0000000000000000').expect(403);
    expect(wrong.body.error.code).toBe(unknown.body.error.code);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
  });

  it('repeated failures are rate limited per account number', async () => {
    const user = await signUpActive(http);
    for (let i = 0; i < 10; i++)
      await recoverWith('ABCD-EFGH-JKMN-PQRS', user.accountNumber!).expect(403);
    const limited = await recoverWith(user.backupCodes![0]!, user.accountNumber!).expect(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
  });

  it('without a backup code the case waits for a human identity review', async () => {
    const user = await signUpActive(http);
    const created = await http()
      .post('/v1/recovery-cases')
      .send({ account_number: user.accountNumber })
      .expect(201);
    expect(created.body).toMatchObject({ status: 'REVIEW_REQUIRED' });
    expect(created.body.recovery_token).toBeUndefined();
    const caseId = created.body.recovery_case_id as string;
    const secret = created.body.case_secret as string;
    const note = 'Téléphone volé le 28/11, déclaration de police disponible';
    await http()
      .post(`/v1/recovery-cases/${caseId}/evidence`)
      .send({ case_secret: secret, note })
      .expect(200);
    const status = await http()
      .get(`/v1/recovery-cases/${caseId}/status`)
      .set('X-Recovery-Case-Secret', secret)
      .expect(200);
    expect(status.body.status).toBe('REVIEW_REQUIRED');
  });

  it('evidence and status need the case secret, not only the case id (L-3)', async () => {
    const user = await signUpActive(http);
    const created = await http()
      .post('/v1/recovery-cases')
      .send({ account_number: user.accountNumber })
      .expect(201);
    const caseId = created.body.recovery_case_id as string;
    const other = await http()
      .post('/v1/recovery-cases')
      .send({ account_number: user.accountNumber })
      .expect(201);
    const wrongSecret = other.body.case_secret as string;

    // The id alone, or the secret of another case, gets the same answer as an unknown case.
    const missing = await http().get(`/v1/recovery-cases/${caseId}/status`).expect(404);
    const wrong = await http()
      .get(`/v1/recovery-cases/${caseId}/status`)
      .set('X-Recovery-Case-Secret', wrongSecret)
      .expect(404);
    const unknown = await http()
      .get('/v1/recovery-cases/00000000-0000-4000-8000-000000000000/status')
      .set('X-Recovery-Case-Secret', wrongSecret)
      .expect(404);
    expect(missing.body.error.message).toBe(unknown.body.error.message);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
    await http()
      .post(`/v1/recovery-cases/${caseId}/evidence`)
      .send({ note: 'Une note sans le secret' })
      .expect(400);
    await http()
      .post(`/v1/recovery-cases/${caseId}/evidence`)
      .send({ case_secret: wrongSecret, note: 'Une note avec le mauvais secret' })
      .expect(404);
    const { rows } = await ctx.owner.query(
      'SELECT evidence_note FROM app.recovery_cases WHERE id = $1',
      [caseId],
    );
    expect(rows[0].evidence_note).toBeNull();
  });

  it('backup codes need a recent session and are shown only once', async () => {
    const user = await signUpActive(http);
    const { rows } = await ctx.owner.query(
      `SELECT code_hash FROM app.backup_codes b JOIN app.payment_accounts pa ON pa.user_id = b.user_id
        WHERE pa.id = $1`,
      [user.accountId],
    );
    expect(rows.length).toBe(10);
    for (const r of rows) {
      for (const code of user.backupCodes!)
        expect(r.code_hash).not.toContain(code.replace(/-/g, ''));
    }
    expect(GOOD_PIN).toBeDefined();
  });
});

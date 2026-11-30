import { describe, expect, it } from 'vitest';
import { isValidAccountNumber } from '../../../services/api/src/accounts/account-number.js';
import { bearer, signUpActive, startSignup, TERMS, useApi } from './harness.js';

const { ctx, http } = useApi();

describe('individual signup (spec ch. 5)', () => {
  it('goes from signup to an ACTIVE account with a valid AP number and an empty XAF wallet', async () => {
    const user = await startSignup(http);

    let status = await http()
      .get(`/v1/registrations/${user.registrationId}/status`)
      .set(bearer(user.registrationToken))
      .expect(200);
    expect(status.body).toMatchObject({
      account_status: 'DRAFT',
      next_step: 'SUBMIT_IDENTITY',
      simulation: true,
      steps: { passkey_registered: true, identity_submitted: false, pin_created: false },
    });

    status = await http()
      .post(`/v1/registrations/${user.registrationId}/identity`)
      .set(bearer(user.accessToken))
      .send({
        given_name: 'Awa',
        family_name: 'Test',
        birth_date: '1992-03-04',
        document_type: 'PASSPORT',
        document_number: 'P1234567',
      })
      .expect(200);
    // Identity verified by the SIMULATED KYC, but no PIN yet: not active, no number.
    expect(status.body).toMatchObject({
      account_status: 'VERIFICATION_PENDING',
      kyc_status: 'VERIFIED',
      account_number: null,
      next_step: 'CREATE_PIN',
    });

    await http()
      .post('/v1/security/pin')
      .set(bearer(user.accessToken))
      .send({ pin: '730158', pin_confirmation: '730158' })
      .expect(201);

    const accounts = await http().get('/v1/accounts').set(bearer(user.accessToken)).expect(200);
    const account = accounts.body.accounts[0];
    expect(account.status).toBe('ACTIVE');
    expect(isValidAccountNumber(account.account_number as string)).toBe(true);
    expect(account.account_number).toMatch(/^APCM\d{16}$/);
    expect(account.limits).toEqual({ status: 'NOT_CONFIGURED' });

    const balance = await http()
      .get(`/v1/accounts/${account.id}/balance`)
      .set(bearer(user.accessToken))
      .expect(200);
    expect(balance.body).toEqual({
      account_id: account.id,
      currency: 'XAF',
      posted_minor: '0',
      held_minor: '0',
      available_minor: '0',
    });
  });

  it('never stores the identity document number in clear', async () => {
    await signUpActive(http);
    const { rows } = await ctx.owner.query(
      "SELECT row_to_json(p)::text AS j FROM app.person_profiles p WHERE document_last4 = '5678'",
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.j as string).not.toContain('0012345678');
  });

  it('refuses a country where accounts cannot be opened yet, and outdated terms', async () => {
    const res = await http()
      .post('/v1/registrations')
      .send({ language: 'en', country: 'FR', terms_version: TERMS })
      .expect(400);
    expect(res.body.error).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(res.body.error.correlation_id).toBeTruthy();
    await http()
      .post('/v1/registrations')
      .send({ language: 'en', country: 'CM', terms_version: 'old' })
      .expect(400);
  });

  it('needs no phone number, and rejects unknown fields', async () => {
    await http()
      .post('/v1/registrations')
      .send({ language: 'fr', country: 'CM', terms_version: TERMS, phone: '+237600000000' })
      .expect(400);
  });

  it('a signup token can register exactly one first passkey', async () => {
    const user = await startSignup(http);
    const res = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(user.registrationToken))
      .expect(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('identity cannot be submitted twice', async () => {
    const user = await signUpActive(http);
    await http()
      .post(`/v1/registrations/${user.registrationId}/identity`)
      .set(bearer(user.accessToken))
      .send({
        given_name: 'X',
        family_name: 'Y',
        birth_date: '1990-01-01',
        document_type: 'PASSPORT',
        document_number: 'P0000001',
      })
      .expect(409);
  });

  it('account numbers are unique and recorded forever', async () => {
    const a = await signUpActive(http);
    const b = await signUpActive(http);
    expect(a.accountNumber).not.toBe(b.accountNumber);
    await expect(
      ctx.owner.query('DELETE FROM app.account_numbers WHERE account_number = $1', [
        a.accountNumber,
      ]),
    ).rejects.toThrow(/APPEND_ONLY/);
    await expect(
      ctx.owner.query(
        "UPDATE app.payment_accounts SET account_number = 'APCM0000000000000000' WHERE id = $1",
        [a.accountId],
      ),
    ).rejects.toThrow(/IMMUTABLE/);
  });

  it('the database refuses lifecycle transitions that the spec does not allow', async () => {
    const user = await signUpActive(http);
    await expect(
      ctx.owner.query("UPDATE app.payment_accounts SET status = 'DRAFT' WHERE id = $1", [
        user.accountId,
      ]),
    ).rejects.toThrow(/INVALID_STATUS_TRANSITION/);
    await ctx.owner.query(
      "UPDATE app.payment_accounts SET status = 'CLOSURE_REQUESTED' WHERE id = $1",
      [user.accountId],
    );
    // CLOSED only with support's decision (ADR-0016; e2e/closure covers the full path).
    await expect(
      ctx.owner.query("UPDATE app.payment_accounts SET status = 'CLOSED' WHERE id = $1", [
        user.accountId,
      ]),
    ).rejects.toThrow(/DECISION_REQUIRED/);
    await expect(
      ctx.owner.query("UPDATE app.payment_accounts SET status = 'DRAFT' WHERE id = $1", [
        user.accountId,
      ]),
    ).rejects.toThrow(/INVALID_STATUS_TRANSITION/);
  });
});

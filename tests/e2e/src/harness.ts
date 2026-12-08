import type { Server } from 'node:http';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, inject } from 'vitest';
import { createApp } from '../../../services/api/src/app.js';
import { loadConfig } from '../../../services/api/src/config.js';
import { createTestDatabase } from '../../financial/src/global-setup.js';
import { FakeAuthenticator } from './fake-authenticator.js';

export const PEPPER = Buffer.alloc(32, 7).toString('base64'); // test-only
export const LINK_KEY = Buffer.alloc(32, 9).toString('base64'); // test-only
export const BANK_KEY = Buffer.alloc(32, 11).toString('base64'); // test-only (simulated bank)
// test-only (simulated funding providers, ADR-0028)
export const FUNDING_KEY = Buffer.alloc(32, 12).toString('base64');
export const TERMS = '2026-11-draft';
export const GOOD_PIN = '483920';

/**
 * Boots the real API against the throwaway database, plus an owner pool for inspection. Every
 * test client shares one address, so the public rate limit is raised unless a test sets it.
 */
export function useApi(env: Record<string, string> = {}, opts: { ownDatabase?: boolean } = {}) {
  const ctx = {} as { app: Awaited<ReturnType<typeof createApp>>; owner: pg.Pool };
  beforeAll(async () => {
    let databaseUrl = inject('databaseUrl');
    // A file that changes global state (an emergency stop) gets a database of its own, so that
    // the files running in parallel never see it.
    // It is dropped with the shared one, once every file has ended.
    if (opts.ownDatabase) {
      const shared = new URL(databaseUrl).pathname.slice(1);
      ({ url: databaseUrl } = await createTestDatabase(databaseUrl, `${shared}_own`));
    }
    ctx.app = await createApp(
      loadConfig({
        APP_ENV: 'test',
        PORT: '1',
        DATABASE_URL: databaseUrl,
        PIN_PEPPER: PEPPER,
        PAYMENT_LINK_KEY: LINK_KEY,
        SIMULATED_BANK_KEY: BANK_KEY,
        SIMULATED_FUNDING_KEY: FUNDING_KEY,
        PUBLIC_RATE_LIMIT_PER_MINUTE: '1000000',
        ...env,
      }),
    );
    await ctx.app.init();
    ctx.owner = new pg.Pool({ connectionString: databaseUrl, max: 3 });
  });
  afterAll(async () => {
    await ctx.app.close();
    await ctx.owner.end();
  });
  const http = () => request(ctx.app.getHttpServer() as Server);
  return { ctx, http };
}

export type Http = ReturnType<typeof useApi>['http'];

export interface SignedUpUser {
  registrationId: string;
  registrationToken: string;
  authenticator: FakeAuthenticator;
  accessToken: string;
  refreshToken: string;
  accountId?: string;
  accountNumber?: string;
  backupCodes?: string[];
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export async function startSignup(http: Http, country = 'CM'): Promise<SignedUpUser> {
  const reg = await http()
    .post('/v1/registrations')
    .send({ language: 'fr', country, terms_version: TERMS })
    .expect(201);
  const registrationToken = reg.body.registration_token as string;
  const authenticator = new FakeAuthenticator();
  const opts = await http()
    .post('/v1/auth/passkeys/registration-options')
    .set(bearer(registrationToken))
    .expect(200);
  const done = await http()
    .post('/v1/auth/passkeys/register')
    .set(bearer(registrationToken))
    .send({
      challenge_id: opts.body.challenge_id,
      credential: authenticator.attest(opts.body.options),
    })
    .expect(201);
  return {
    registrationId: reg.body.registration_id as string,
    registrationToken,
    authenticator,
    accessToken: done.body.session.access_token as string,
    refreshToken: done.body.session.refresh_token as string,
  };
}

/** Full signup to an ACTIVE account: passkey, identity, PIN, backup codes. */
export async function signUpActive(
  http: Http,
  pin = GOOD_PIN,
  country = 'CM',
): Promise<SignedUpUser> {
  const user = await startSignup(http, country);
  await http()
    .post(`/v1/registrations/${user.registrationId}/identity`)
    .set(bearer(user.accessToken))
    .send({
      given_name: 'Test',
      family_name: 'Utilisateur',
      birth_date: '1990-05-17',
      document_type: 'NATIONAL_ID',
      document_number: 'CM-0012345678',
    })
    .expect(200);
  await http()
    .post('/v1/security/pin')
    .set(bearer(user.accessToken))
    .send({ pin, pin_confirmation: pin })
    .expect(201);
  const codes = await http()
    .post('/v1/security/backup-codes')
    .set(bearer(user.accessToken))
    .expect(201);
  const accounts = await http().get('/v1/accounts').set(bearer(user.accessToken)).expect(200);
  return {
    ...user,
    backupCodes: codes.body.backup_codes as string[],
    accountId: accounts.body.accounts[0].id as string,
    accountNumber: accounts.body.accounts[0].account_number as string,
  };
}

/** Full passkey login; asserts the final HTTP status. */
export async function login(http: Http, authenticator: FakeAuthenticator, status = 200) {
  const opts = await http().post('/v1/auth/passkeys/login-options').expect(200);
  return http()
    .post('/v1/auth/passkeys/login')
    .send({
      challenge_id: opts.body.challenge_id,
      credential: authenticator.assert(opts.body.options),
    })
    .expect(status);
}

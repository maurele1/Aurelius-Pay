import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, GOOD_PIN, login, signUpActive, type SignedUpUser, useApi } from './harness.js';
import { decideCase, openCase, queue, seedStaff, type StaffUser } from './ops-harness.js';
import { fund } from './payments-harness.js';

/** Account closure (spec ch. 5, 21; TC-G05; ADR-0016), end to end through the API. */
const { ctx, http } = useApi();
let support: StaffUser;
let compliance: StaffUser;

beforeAll(async () => {
  [support, compliance] = await Promise.all([
    seedStaff(http, ctx.owner, ['SUPPORT']),
    seedStaff(http, ctx.owner, ['COMPLIANCE']),
  ]);
});

const ask = (user: SignedUpUser, pin = GOOD_PIN) =>
  http()
    .post(`/v1/accounts/${user.accountId}/closure`)
    .set(bearer(user.accessToken))
    .send({ pin, reason: 'Je quitte le pays' });

async function states(user: SignedUpUser) {
  const { rows } = await ctx.owner.query<{ account: string; wallet: string; person: string }>(
    `SELECT pa.status AS account, la.status AS wallet, u.status AS person
       FROM app.payment_accounts pa
       JOIN ledger.ledger_accounts la ON la.id = pa.ledger_account_id
       JOIN app.users u ON u.id = pa.user_id
      WHERE pa.id = $1`,
    [user.accountId],
  );
  return rows[0]!;
}

async function closureCase(user: SignedUpUser) {
  const { rows } = await ctx.owner.query<{ id: string }>(
    `SELECT id FROM app.account_closure_requests WHERE payment_account_id = $1 AND status = 'REQUESTED'`,
    [user.accountId],
  );
  return rows[0]!.id;
}

describe('closing an account (TC-G05)', () => {
  it('is refused while money or an operation remains, and with a wrong PIN', async () => {
    const user = await signUpActive(http);
    await fund(ctx.owner, user.accountId!, 1500n);
    const refused = await ask(user).expect(409);
    expect(refused.body.error.details).toMatchObject({
      reason: 'BALANCE_NOT_ZERO',
      blockers: ['BALANCE_NOT_ZERO'],
    });
    const status = await http()
      .get(`/v1/accounts/${user.accountId}/closure`)
      .set(bearer(user.accessToken))
      .expect(200);
    expect(status.body).toMatchObject({ request: null, blockers: ['BALANCE_NOT_ZERO'] });

    const empty = await signUpActive(http);
    const wrong = await ask(empty, '000001').expect(422);
    expect(wrong.body.error.code).toBe('PIN_INVALID');
    expect((await states(empty)).account).toBe('ACTIVE');
  });

  it("another holder's account answers like a missing one", async () => {
    const [a, b] = await Promise.all([signUpActive(http), signUpActive(http)]);
    await http()
      .post(`/v1/accounts/${b.accountId}/closure`)
      .set(bearer(a.accessToken))
      .send({ pin: GOOD_PIN })
      .expect(404);
    await http().get(`/v1/accounts/${b.accountId}/closure`).set(bearer(a.accessToken)).expect(404);
  });

  it('freezes the wallet from the request on, and the holder can withdraw it', async () => {
    const user = await signUpActive(http);
    const created = await ask(user).expect(201);
    expect(created.body).toMatchObject({ status: 'REQUESTED', reason: 'Je quitte le pays' });
    expect(await states(user)).toMatchObject({ account: 'CLOSURE_REQUESTED', wallet: 'FROZEN' });

    // Nothing can arrive: the ledger refuses any line on a frozen wallet.
    await expect(fund(ctx.owner, user.accountId!, 100n)).rejects.toThrow(/ACCOUNT_RESTRICTED/);
    const payer = await signUpActive(http);
    const lookup = await http()
      .post('/v1/beneficiary-lookups')
      .set(bearer(payer.accessToken))
      .send({ account_number: user.accountNumber });
    expect(lookup.status).not.toBe(201);
    await ask(user).expect(409);

    const cancelled = await http()
      .post(`/v1/accounts/${user.accountId}/closure/cancel`)
      .set(bearer(user.accessToken))
      .expect(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    expect(await states(user)).toMatchObject({ account: 'ACTIVE', wallet: 'ACTIVE' });
    await fund(ctx.owner, user.accountId!, 100n);
  });

  it('support closes it: no way in any more, every record kept, the holder is told', async () => {
    const user = await signUpActive(http);
    await ask(user).expect(201);
    const caseId = await closureCase(user);

    const list = await queue(http, support, 'closure').expect(200);
    expect(list.body.items.map((i: { case_id: string }) => i.case_id)).toContain(caseId);
    const opened = await openCase(http, support, 'closure', caseId).expect(200);
    expect(opened.body.allowed_decisions).toEqual(['CLOSE', 'REJECT']);
    expect(opened.body.details).toMatchObject({ posted_minor: '0', held_minor: '0' });

    // Compliance reads the queue but does not decide it.
    await decideCase(http, compliance, 'closure', caseId, 'CLOSE').expect(403);
    await decideCase(
      http,
      support,
      'closure',
      caseId,
      'CLOSE',
      'Compte vide, identité vérifiée',
    ).expect(201);
    await decideCase(http, support, 'closure', caseId, 'REJECT').expect(409);

    expect(await states(user)).toEqual({ account: 'CLOSED', wallet: 'CLOSED', person: 'CLOSED' });
    await http().get('/v1/accounts').set(bearer(user.accessToken)).expect(401);
    await login(http, user.authenticator, 401);

    // A closed account never reopens.
    await expect(
      ctx.owner.query(`UPDATE app.payment_accounts SET status = 'ACTIVE' WHERE id = $1`, [
        user.accountId,
      ]),
    ).rejects.toThrow(/INVALID_STATUS_TRANSITION/);

    // The number is never reused and the history stays.
    const kept = await ctx.owner.query(
      `SELECT (SELECT count(*) FROM app.account_numbers WHERE account_number = $1)::int AS numbers,
              (SELECT count(*) FROM app.account_status_history WHERE payment_account_id = $2
                  AND to_status IN ('CLOSURE_REQUESTED', 'CLOSED'))::int AS history`,
      [user.accountNumber, user.accountId],
    );
    expect(kept.rows[0]).toEqual({ numbers: 1, history: 2 });
    const notices = await ctx.owner.query<{ notice: string }>(
      `SELECT payload->>'notice' AS notice FROM app.outbox_events
        WHERE topic = 'security.notice' AND aggregate_id = (SELECT user_id::text FROM app.payment_accounts WHERE id = $1)`,
      [user.accountId],
    );
    expect(notices.rows.map((r) => r.notice)).toEqual(
      expect.arrayContaining(['CLOSURE_REQUESTED', 'ACCOUNT_CLOSED']),
    );
  });

  it('support can refuse: the account is active again', async () => {
    const user = await signUpActive(http);
    await ask(user).expect(201);
    const caseId = await closureCase(user);
    await decideCase(http, support, 'closure', caseId, 'REJECT', 'Enquête en cours').expect(201);
    expect(await states(user)).toMatchObject({ account: 'ACTIVE', wallet: 'ACTIVE' });
    const status = await http()
      .get(`/v1/accounts/${user.accountId}/closure`)
      .set(bearer(user.accessToken))
      .expect(200);
    expect(status.body.request.status).toBe('REJECTED');
  });

  it('the database refuses a closure without the decision, or of an account with money', async () => {
    const user = await signUpActive(http);
    await expect(
      ctx.owner.query(
        `UPDATE app.payment_accounts SET status = 'CLOSURE_REQUESTED' WHERE id = $1`,
        [user.accountId],
      ),
    ).resolves.toBeDefined();
    await expect(
      ctx.owner.query(`UPDATE app.payment_accounts SET status = 'CLOSED' WHERE id = $1`, [
        user.accountId,
      ]),
    ).rejects.toThrow(/DECISION_REQUIRED/);

    const rich = await signUpActive(http);
    await fund(ctx.owner, rich.accountId!, 10n);
    await expect(
      ctx.owner.query(
        `UPDATE app.payment_accounts SET status = 'CLOSURE_REQUESTED' WHERE id = $1`,
        [rich.accountId],
      ),
    ).rejects.toThrow(/ACCOUNT_NOT_EMPTY/);
  });

  it('money arriving during the request: either the money or the closure, never both', async () => {
    for (let i = 0; i < 3; i++) {
      const user = await signUpActive(http);
      const [request, funding] = await Promise.allSettled([
        ask(user),
        fund(ctx.owner, user.accountId!, 700n),
      ]);
      const asked = request.status === 'fulfilled' && request.value.status === 201;
      const funded = funding.status === 'fulfilled';
      expect(asked !== funded).toBe(true);
      const s = await states(user);
      expect(s.account).toBe(asked ? 'CLOSURE_REQUESTED' : 'ACTIVE');
    }
  });
});

describe('data rights (TC-G05)', () => {
  it('the holder downloads their data, and only theirs', async () => {
    const user = await signUpActive(http);
    await fund(ctx.owner, user.accountId!, 2500n);
    const res = await http().get('/v1/privacy/export').set(bearer(user.accessToken)).expect(200);
    expect(res.body).toMatchObject({
      format_version: 1,
      identity: { given_name: 'Test', document_type: 'NATIONAL_ID', document_last4: '5678' },
      accounts: [{ id: user.accountId, account_number: user.accountNumber, posted_minor: '2500' }],
      movements: [{ side: 'CREDIT', amount_minor: '2500', currency: 'XAF' }],
      simulation: true,
    });
    expect(res.body.retention[0]).toMatchObject({ years_after_closure: 10, status: 'FROM_SPEC' });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('CM-0012345678');
    expect(text).not.toMatch(/document_digest|verifier|public_key|code_hash/);
    const audit = await ctx.owner.query(
      `SELECT 1 FROM app.audit_events WHERE action = 'PERSONAL_DATA_EXPORTED' AND object_id = (
         SELECT user_id::text FROM app.payment_accounts WHERE id = $1)`,
      [user.accountId],
    );
    expect(audit.rowCount).toBe(1);
  });

  it('a rectification is answered by compliance; the holder reads the answer', async () => {
    const user = await signUpActive(http);
    const created = await http()
      .post('/v1/privacy/requests')
      .set(bearer(user.accessToken))
      .send({ kind: 'RECTIFICATION', details: 'Mon nom de famille est mal orthographié' })
      .expect(201);
    expect(created.body).toMatchObject({ kind: 'RECTIFICATION', status: 'OPEN', answer: null });
    expect(created.body.reference).toMatch(/^DR-[0-9A-Z]{10}$/);

    const search = await http()
      .get('/v1/ops/search')
      .query({ q: created.body.reference })
      .set(bearer(compliance.accessToken))
      .expect(200);
    expect(search.body.items).toHaveLength(1);
    await decideCase(http, support, 'data-rights', created.body.id, 'ANSWER').expect(403);
    await decideCase(
      http,
      compliance,
      'data-rights',
      created.body.id,
      'ANSWER',
      'Nom corrigé après vérification de la pièce',
    ).expect(201);

    const mine = await http().get('/v1/privacy/requests').set(bearer(user.accessToken)).expect(200);
    expect(mine.body.requests[0]).toMatchObject({
      status: 'ANSWERED',
      answer: 'Nom corrigé après vérification de la pièce',
    });
  });

  it('at most 3 requests open at once, and another person never sees them', async () => {
    const [user, other] = await Promise.all([signUpActive(http), signUpActive(http)]);
    const send = () =>
      http()
        .post('/v1/privacy/requests')
        .set(bearer(user.accessToken))
        .send({ kind: 'ERASURE', details: `Effacer mes préférences ${randomUUID()}` });
    const results = await Promise.all([send(), send(), send(), send()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 201, 409]);
    const theirs = await http()
      .get('/v1/privacy/requests')
      .set(bearer(other.accessToken))
      .expect(200);
    expect(theirs.body.requests).toEqual([]);
  });
});

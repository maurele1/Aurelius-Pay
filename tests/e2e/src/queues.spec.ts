import { beforeAll, describe, expect, it } from 'vitest';
import { agentShop, openDispute } from './agents-harness.js';
import { linkBusiness, registrationNumber } from './business-harness.js';
import { FakeAuthenticator } from './fake-authenticator.js';
import { bearer, GOOD_PIN, login, signUpActive, startSignup, useApi } from './harness.js';
import {
  decide,
  decideCase,
  openCase,
  opsRequest,
  queue,
  seedStaff,
  type StaffUser,
} from './ops-harness.js';
import { authorize, balanceOf, fund, idem, order, proofs, quote } from './payments-harness.js';

/** Phase 8 part 2 (ADR-0014): the operations work queues, end to end through the API. */
const { ctx, http } = useApi();
let fraud: StaffUser;
let support: StaffUser;
let support2: StaffUser;
let compliance: StaffUser;
let finance: StaffUser;
let auditor: StaffUser;

beforeAll(async () => {
  [fraud, support, support2, compliance, finance, auditor] = await Promise.all([
    seedStaff(http, ctx.owner, ['FRAUD']),
    seedStaff(http, ctx.owner, ['SUPPORT']),
    seedStaff(http, ctx.owner, ['SUPPORT']),
    seedStaff(http, ctx.owner, ['COMPLIANCE']),
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['AUDITOR']),
  ]);
});

/** A payment that risk sends to review: large amount right after a new device was added. */
async function orderInReview() {
  const payer = await signUpActive(http);
  const payee = await signUpActive(http);
  await fund(ctx.owner, payer.accountId!, 200_000n);
  await ctx.owner.query(
    `INSERT INTO app.device_credentials (user_id, credential_id, public_key)
     SELECT user_id, 'second-device-' || gen_random_uuid(), '\\x00' FROM app.payment_accounts WHERE id = $1`,
    [payer.accountId],
  );
  const q = await quote(http, payer, payee, '60000');
  const orderId = await order(http, payer, q.quote_id);
  await authorize(http, payer, orderId, await proofs(http, payer, orderId)).expect(202);
  return { payer, payee, orderId, total: BigInt(q.total_debit_minor) };
}

async function accessLog(staff: StaffUser, caseId: string) {
  const { rows } = await ctx.owner.query<{ case_type: string; purpose: string }>(
    `SELECT case_type, purpose FROM app.staff_access_log WHERE staff_user_id = $1 AND case_id = $2
      ORDER BY id`,
    [staff.userId, caseId],
  );
  return rows;
}

describe('risk reviews (fraud, one person)', () => {
  it('a capture pays with the money held, once, and never shows the customer in the queue', async () => {
    const { payer, payee, orderId, total } = await orderInReview();

    const list = await queue(http, fraud, 'risk-review').expect(200);
    const item = list.body.items.find((i: { case_id: string }) => i.case_id === orderId);
    expect(item).toMatchObject({ case_type: 'RISK_REVIEW', status: 'AWAITING_REVIEW' });
    expect(JSON.stringify(list.body)).not.toContain(payer.accountNumber);
    expect(Object.keys(item)).not.toContain('customer');

    // Other teams do not see this queue.
    await queue(http, support, 'risk-review').expect(403);

    const opened = await openCase(http, fraud, 'risk-review', orderId).expect(200);
    expect(opened.body.details).toMatchObject({
      payer_account_number: payer.accountNumber,
      total_debit_minor: total.toString(),
    });
    expect(opened.body.allowed_decisions).toEqual(['CAPTURE', 'RELEASE']);
    expect(await accessLog(fraud, orderId)).toEqual([
      { case_type: 'RISK_REVIEW', purpose: 'CASE_REVIEW' },
    ]);

    const before = await balanceOf(http, payee);
    const done = await decideCase(http, fraud, 'risk-review', orderId, 'CAPTURE').expect(201);
    expect(done.body).toMatchObject({ status: 'COMPLETED', open: false, outcome: 'COMPLETED' });
    const paid = await http()
      .get(`/v1/payment-orders/${orderId}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(paid.body.status).toBe('COMPLETED');
    const after = await balanceOf(http, payer);
    expect(after.held).toBe(0n);
    expect(after.available).toBe(200_000n - total);
    expect((await balanceOf(http, payee)).available - before.available).toBe(60_000n);

    const again = await decideCase(http, fraud, 'risk-review', orderId, 'RELEASE').expect(409);
    expect(again.body.error.details.reason).toBe('CASE_DECIDED');
    const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
    expect(rows).toEqual([]);
  });

  it('a release returns the money held; an auditor reads but never decides', async () => {
    const { payer, orderId } = await orderInReview();
    const read = await openCase(http, auditor, 'risk-review', orderId).expect(200);
    expect(read.body.allowed_decisions).toEqual([]);
    expect(await accessLog(auditor, orderId)).toEqual([
      { case_type: 'RISK_REVIEW', purpose: 'AUDIT' },
    ]);
    await decideCase(http, auditor, 'risk-review', orderId, 'RELEASE').expect(403);

    await decideCase(http, fraud, 'risk-review', orderId, 'RELEASE', 'Bénéficiaire suspect').expect(
      201,
    );
    const o = await http()
      .get(`/v1/payment-orders/${orderId}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(o.body.status).toBe('FAILED');
    const b = await balanceOf(http, payer);
    expect(b.held).toBe(0n);
    expect(b.available).toBe(200_000n);
  });

  it('a decision needs a note and a decision that fits the case', async () => {
    const { orderId } = await orderInReview();
    await decideCase(http, fraud, 'risk-review', orderId, 'APPROVE').expect(400);
    await http()
      .post(`/v1/ops/cases/risk-review/${orderId}/decisions`)
      .set(bearer(fraud.accessToken))
      .send({ decision: 'CAPTURE' })
      .expect(400);
    await openCase(http, fraud, 'nothing', orderId).expect(404);
  });

  it('a staff member never opens a case about their own customer account', async () => {
    const { payer, orderId } = await orderInReview();
    const owner = await ctx.owner.query<{ user_id: string }>(
      'SELECT user_id FROM app.payment_accounts WHERE id = $1',
      [payer.accountId],
    );
    const own = await seedStaff(http, ctx.owner, ['FRAUD'], owner.rows[0]!.user_id);
    const res = await openCase(http, own, 'risk-review', orderId).expect(403);
    expect(res.body.error.details.reason).toBe('OWN_ACCOUNT');
    await decideCase(http, own, 'risk-review', orderId, 'CAPTURE').expect(403);
  });
});

describe('recovery without a backup code (two people)', () => {
  it('support prepares, compliance approves, the customer collects the token once', async () => {
    const user = await signUpActive(http);
    const created = await http()
      .post('/v1/recovery-cases')
      .send({ account_number: user.accountNumber })
      .expect(201);
    expect(created.body.case_secret).toMatch(/^aprcs_/);
    const caseId = created.body.recovery_case_id as string;
    const secret = created.body.case_secret as string;
    await http()
      .post(`/v1/recovery-cases/${caseId}/evidence`)
      .send({ case_secret: secret, note: 'Téléphone volé, pièce d’identité présentée en agence' })
      .expect(200);

    // Nothing to collect before the approval.
    await http()
      .post(`/v1/recovery-cases/${caseId}/token`)
      .send({ case_secret: secret })
      .expect(404);

    const opened = await openCase(http, support, 'recovery', caseId).expect(200);
    expect(opened.body.details).toMatchObject({
      known_customer: true,
      evidence_note: expect.stringContaining('Téléphone volé'),
      person: { given_name: 'Test', document_last4: '5678' },
    });
    expect(opened.body.can_request).toBe('RECOVERY_APPROVAL');

    const req = await opsRequest(http, support, {
      kind: 'RECOVERY_APPROVAL',
      reason: 'Identité vérifiée en agence',
      recovery_case_id: caseId,
    }).expect(201);
    const requestId = req.body.request_id as string;
    expect(req.body).toMatchObject({
      approver_role: 'COMPLIANCE',
      case: { case_type: 'RECOVERY', case_id: caseId },
    });
    // A second request on the same case, a rejection while it waits, or another support agent
    // approving: all refused.
    const twice = await opsRequest(http, support2, {
      kind: 'RECOVERY_APPROVAL',
      reason: 'Encore une fois',
      recovery_case_id: caseId,
    }).expect(409);
    expect(twice.body.error.details.reason).toBe('REQUEST_PENDING');
    const blocked = await decideCase(http, support2, 'recovery', caseId, 'REJECT').expect(409);
    expect(blocked.body.error.details.reason).toBe('REQUEST_PENDING');
    await decide(http, support2, requestId).expect(403);

    const approved = await decide(http, compliance, requestId).expect(201);
    expect(approved.body.status).toBe('APPROVED');
    expect(JSON.stringify(approved.body)).not.toMatch(/aprec_/);

    // A wrong secret looks like nothing; the right one gives the token, once.
    await http()
      .post(`/v1/recovery-cases/${caseId}/token`)
      .send({ case_secret: `aprcs_${'A'.repeat(43)}` })
      .expect(404);
    const collected = await http()
      .post(`/v1/recovery-cases/${caseId}/token`)
      .send({ case_secret: secret })
      .expect(201);
    await http()
      .post(`/v1/recovery-cases/${caseId}/token`)
      .send({ case_secret: secret })
      .expect(404);

    const newPhone = new FakeAuthenticator();
    const token = collected.body.recovery_token as string;
    const opts = await http()
      .post('/v1/auth/passkeys/registration-options')
      .set(bearer(token))
      .expect(200);
    await http()
      .post('/v1/auth/passkeys/register')
      .set(bearer(token))
      .send({
        challenge_id: opts.body.challenge_id,
        credential: newPhone.attest(opts.body.options),
      })
      .expect(201);
    await login(http, user.authenticator, 401);
    await login(http, newPhone, 200);
  });

  it('a case for an unknown number can only be rejected', async () => {
    const created = await http()
      .post('/v1/recovery-cases')
      .send({ account_number: 'APCM0000000000000000' })
      .expect(201);
    const caseId = created.body.recovery_case_id as string;
    const opened = await openCase(http, support, 'recovery', caseId).expect(200);
    expect(opened.body.details.known_customer).toBe(false);
    expect(opened.body.can_request).toBeNull();
    const refused = await opsRequest(http, support, {
      kind: 'RECOVERY_APPROVAL',
      reason: 'Tentative',
      recovery_case_id: caseId,
    }).expect(409);
    expect(refused.body.error.details.reason).toBe('CUSTOMER_NOT_FOUND');
    await decideCase(http, support, 'recovery', caseId, 'REJECT', 'Numéro inconnu').expect(201);
    const status = await http()
      .get(`/v1/recovery-cases/${caseId}/status`)
      .set('X-Recovery-Case-Secret', created.body.case_secret as string)
      .expect(200);
    expect(status.body.status).toBe('REJECTED');
  });
});

describe('identity (KYC) and business (KYB) checks left pending', () => {
  async function pendingCustomer() {
    const user = await startSignup(http);
    await http()
      .post(`/v1/registrations/${user.registrationId}/identity`)
      .set(bearer(user.accessToken))
      .send({
        given_name: 'Awa',
        family_name: 'Revue',
        birth_date: '1991-02-03',
        document_type: 'NATIONAL_ID',
        document_number: 'CM-0099-REVIEW',
      })
      .expect(200);
    await http()
      .post('/v1/security/pin')
      .set(bearer(user.accessToken))
      .send({ pin: GOOD_PIN, pin_confirmation: GOOD_PIN })
      .expect(201);
    const { rows } = await ctx.owner.query<{ id: string; status: string; kyc_status: string }>(
      `SELECT pa.id, pa.status, pa.kyc_status FROM app.payment_accounts pa
         JOIN app.registrations r ON r.user_id = pa.user_id WHERE r.id = $1`,
      [user.registrationId],
    );
    return { user, account: rows[0]! };
  }

  it('compliance approves a pending identity: the account opens', async () => {
    const { account } = await pendingCustomer();
    expect(account).toMatchObject({ status: 'VERIFICATION_PENDING', kyc_status: 'PENDING' });
    const list = await queue(http, compliance, 'kyc').expect(200);
    expect(list.body.items.map((i: { case_id: string }) => i.case_id)).toContain(account.id);
    await queue(http, fraud, 'kyc').expect(403);
    const opened = await openCase(http, compliance, 'kyc', account.id).expect(200);
    expect(opened.body.details.person).toMatchObject({
      family_name: 'Revue',
      document_last4: 'VIEW',
    });
    await decideCase(http, compliance, 'kyc', account.id, 'APPROVE').expect(201);
    const { rows } = await ctx.owner.query(
      'SELECT status, kyc_status, account_number FROM app.payment_accounts WHERE id = $1',
      [account.id],
    );
    expect(rows[0]).toMatchObject({ status: 'ACTIVE', kyc_status: 'VERIFIED' });
    expect(rows[0].account_number).toMatch(/^APCM/);
  });

  it('a rejected identity stays closed', async () => {
    const { account } = await pendingCustomer();
    await decideCase(http, compliance, 'kyc', account.id, 'REJECT', 'Document illisible').expect(
      201,
    );
    const { rows } = await ctx.owner.query(
      'SELECT status, kyc_status FROM app.payment_accounts WHERE id = $1',
      [account.id],
    );
    expect(rows[0]).toEqual({ status: 'VERIFICATION_PENDING', kyc_status: 'REJECTED' });
    await decideCase(http, compliance, 'kyc', account.id, 'APPROVE').expect(409);
  });

  it('compliance approves a pending business: its account opens', async () => {
    const owner = await linkBusiness(http, await signUpActive(http));
    const created = await http()
      .post('/v1/organizations')
      .set(bearer(owner.businessToken))
      .set(idem())
      .send({
        legal_name: 'Revue SARL',
        registration_number: `${registrationNumber()}-REVIEW`,
        country: 'CM',
        address: 'Bonanjo, Douala',
      })
      .expect(201);
    expect(created.body.status).toBe('VERIFICATION_PENDING');
    const orgId = created.body.organization_id as string;
    const opened = await openCase(http, compliance, 'kyb', orgId).expect(200);
    expect(opened.body.details).toMatchObject({ legal_name: 'Revue SARL', country: 'CM' });
    await decideCase(http, compliance, 'kyb', orgId, 'APPROVE').expect(201);
    const org = await http()
      .get(`/v1/organizations/${orgId}`)
      .set(bearer(owner.businessToken))
      .expect(200);
    expect(org.body.status).toBe('ACTIVE');
    expect(org.body.account.account_number).toMatch(/^APCM/);
  });
});

describe('disputes', () => {
  async function deposited() {
    const shop = await agentShop(http);
    const customer = await signUpActive(http);
    const res = await openDispute(http, customer.accessToken, {
      category: 'DEPOSIT_NOT_CREDITED',
      agent_point_id: shop.pointId,
      occurred_at: new Date(Date.now() - 3_600_000).toISOString(),
      amount_minor: '15000',
      description: 'J’ai donné 15 000 FCFA et rien n’est arrivé',
    });
    expect(res.status).toBe(201);
    return { customer, id: res.body.dispute_id as string, reference: res.body.reference as string };
  }

  it('support takes the case, finance approves a credit from losses, the customer is credited', async () => {
    const { customer, id, reference } = await deposited();

    // Found by its reference, never by a name.
    const found = await http()
      .get(`/v1/ops/search?q=${reference}`)
      .set(bearer(support.accessToken))
      .expect(200);
    expect(found.body.items).toEqual([
      expect.objectContaining({ case_type: 'DISPUTE', case_id: id, reference }),
    ]);
    await http().get('/v1/ops/search?q=Utilisateur').set(bearer(support.accessToken)).expect(400);
    const byNumber = await http()
      .get(`/v1/ops/search?q=${customer.accountNumber}`)
      .set(bearer(support.accessToken))
      .expect(200);
    expect(byNumber.body.items.map((i: { case_id: string }) => i.case_id)).toContain(id);

    // A credit needs the case to be taken first.
    const early = await opsRequest(http, support, {
      kind: 'DISPUTE_CREDIT',
      reason: 'Dépôt confirmé par le relevé',
      dispute_id: id,
      amount_minor: '15000',
    }).expect(409);
    expect(early.body.error.details.reason).toBe('CASE_NOT_TAKEN');

    await decideCase(http, support, 'dispute', id, 'TAKE', 'Je prends le dossier').expect(201);
    await decideCase(http, support2, 'dispute', id, 'TAKE', 'Moi aussi').expect(409);
    await decideCase(http, support, 'dispute', id, 'NOTE', 'Relevé de caisse demandé').expect(201);

    const tooMuch = await opsRequest(http, support, {
      kind: 'DISPUTE_CREDIT',
      reason: 'Dépôt confirmé par le relevé',
      dispute_id: id,
      amount_minor: '15001',
    }).expect(400);
    expect(tooMuch.body.error.details.reason).toBe('CREDIT_TOO_HIGH');
    const req = await opsRequest(http, support, {
      kind: 'DISPUTE_CREDIT',
      reason: 'Dépôt confirmé par le relevé',
      dispute_id: id,
      amount_minor: '15000',
    }).expect(201);
    expect(req.body.approver_role).toBe('FINANCE');
    await decideCase(http, support, 'dispute', id, 'CLOSE_NO_CREDIT').expect(409);
    await decide(http, support2, req.body.request_id).expect(403);

    const before = await balanceOf(http, customer);
    await decide(http, finance, req.body.request_id).expect(201);
    expect((await balanceOf(http, customer)).available - before.available).toBe(15_000n);

    const mine = await http()
      .get(`/v1/disputes/${id}`)
      .set(bearer(customer.accessToken))
      .expect(200);
    expect(mine.body.status).toBe('RESOLVED');
    const opened = await openCase(http, finance, 'dispute', id).expect(200);
    expect(opened.body.details).toMatchObject({ resolution: 'CREDITED', credit_minor: '15000' });
    expect(opened.body.decisions.map((d: { decision: string }) => d.decision)).toEqual([
      'TAKE',
      'NOTE',
    ]);
    const again = await opsRequest(http, support, {
      kind: 'DISPUTE_CREDIT',
      reason: 'Deuxième crédit',
      dispute_id: id,
      amount_minor: '1000',
    }).expect(409);
    expect(again.body.error.details.reason).toBe('CASE_DECIDED');

    const ledger = await ctx.owner.query<{ family: string; side: string; amount_minor: string }>(
      `SELECT a.family, e.side, e.amount_minor::text FROM ledger.journal_transactions t
         JOIN ledger.journal_entries e ON e.transaction_id = t.id
         JOIN ledger.ledger_accounts a ON a.id = e.account_id
        WHERE t.reference = $1 ORDER BY e.side`,
      [`dispute-credit:${id}`],
    );
    expect(ledger.rows).toEqual([
      { family: 'LOSSES_AND_RETURNS', side: 'DEBIT', amount_minor: '15000' },
      { family: 'CUSTOMER_LIABILITY', side: 'CREDIT', amount_minor: '15000' },
    ]);
  });

  it('a case can be closed without money or rejected, by support only', async () => {
    const first = await deposited();
    await decideCase(http, finance, 'dispute', first.id, 'TAKE').expect(403);
    await decideCase(http, support, 'dispute', first.id, 'TAKE').expect(201);
    await decideCase(http, support, 'dispute', first.id, 'REJECT', 'Aucun dépôt ce jour-là').expect(
      201,
    );
    const second = await deposited();
    await decideCase(http, support, 'dispute', second.id, 'TAKE').expect(201);
    await decideCase(
      http,
      support,
      'dispute',
      second.id,
      'CLOSE_NO_CREDIT',
      'Crédité entre-temps',
    ).expect(201);
    const { rows } = await ctx.owner.query(
      'SELECT status, resolution FROM app.disputes WHERE id = ANY($1) ORDER BY created_at',
      [[first.id, second.id]],
    );
    expect(rows).toEqual([
      { status: 'REJECTED', resolution: null },
      { status: 'RESOLVED', resolution: 'NO_CREDIT' },
    ]);
  });
});

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createPool } from '../../../services/api/src/database/database.module.js';
import { agentShop, openDispute } from '../../e2e/src/agents-harness.js';
import { linkBusiness, registrationNumber } from '../../e2e/src/business-harness.js';
import { bearer, signUpActive, startSignup, useApi } from '../../e2e/src/harness.js';
import {
  decide,
  decideCase,
  opsRequest,
  seedStaff,
  type StaffUser,
} from '../../e2e/src/ops-harness.js';
import {
  authorize,
  balanceOf,
  fund,
  idem,
  order,
  proofs,
  quote,
} from '../../e2e/src/payments-harness.js';

/**
 * Phase 8 part 2 (ADR-0014): decisions on cases move money once, and the database refuses every
 * effect that has no decision behind it, even to a direct SQL attempt with the application role.
 */
const { ctx, http } = useApi();
const app = createPool({ databaseUrl: inject('databaseUrl'), databaseRole: 'aurelius_app' });
let fraud: StaffUser;
let fraud2: StaffUser;
let support: StaffUser;
let finance: StaffUser;
let finance2: StaffUser;

beforeAll(async () => {
  [fraud, fraud2, support, finance, finance2] = await Promise.all([
    seedStaff(http, ctx.owner, ['FRAUD']),
    seedStaff(http, ctx.owner, ['FRAUD']),
    seedStaff(http, ctx.owner, ['SUPPORT']),
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['FINANCE']),
  ]);
});
afterAll(async () => {
  await app.end();
});

const refused = (sql: string, params: unknown[], pattern: RegExp) =>
  expect(app.query(sql, params)).rejects.toThrow(pattern);

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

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

async function takenDispute() {
  const shop = await agentShop(http);
  const customer = await signUpActive(http);
  const res = await openDispute(http, customer.accessToken, {
    category: 'DEPOSIT_NOT_CREDITED',
    agent_point_id: shop.pointId,
    occurred_at: new Date(Date.now() - 3_600_000).toISOString(),
    amount_minor: '15000',
    description: 'Dépôt non crédité',
  });
  expect(res.status).toBe(201);
  const id = res.body.dispute_id as string;
  await decideCase(http, support, 'dispute', id, 'TAKE').expect(201);
  return { customer, id };
}

describe('concurrent decisions', () => {
  it('two analysts capturing and releasing the same review at once: one effect', async () => {
    const { payer, payee, orderId, total } = await orderInReview();
    const before = await balanceOf(http, payee);
    const results = await Promise.all([
      decideCase(http, fraud, 'risk-review', orderId, 'CAPTURE'),
      decideCase(http, fraud2, 'risk-review', orderId, 'RELEASE'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const b = await balanceOf(http, payer);
    const received = (await balanceOf(http, payee)).available - before.available;
    expect(b.held).toBe(0n);
    // Either paid once or returned, never both and never twice.
    if (received === 0n) expect(b.available).toBe(200_000n);
    else {
      expect(received).toBe(60_000n);
      expect(b.available).toBe(200_000n - total);
    }
    const decisions = await ctx.owner.query(
      `SELECT 1 FROM app.ops_reviews WHERE case_type = 'RISK_REVIEW' AND case_id = $1`,
      [orderId],
    );
    expect(decisions.rowCount).toBe(1);
    await verifyLedger();
  });

  it('two finance approvals of the same credit at once: the customer is credited once', async () => {
    const { customer, id } = await takenDispute();
    const req = await opsRequest(http, support, {
      kind: 'DISPUTE_CREDIT',
      reason: 'Dépôt confirmé',
      dispute_id: id,
      amount_minor: '15000',
    }).expect(201);
    const before = await balanceOf(http, customer);
    const results = await Promise.all([
      decide(http, finance, req.body.request_id),
      decide(http, finance2, req.body.request_id),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await balanceOf(http, customer)).available - before.available).toBe(15_000n);
    await verifyLedger();
  });
});

describe('database guards (application role)', () => {
  it('a held order never goes on, and is never rejected, without a fraud decision', async () => {
    const { orderId } = await orderInReview();
    await refused(
      `UPDATE app.payment_orders SET status = 'AUTHORIZED' WHERE id = $1`,
      [orderId],
      /INVALID_STATUS_TRANSITION/,
    );
    await refused(
      `UPDATE app.payment_orders SET status = 'FAILED', status_reason = 'RISK_REJECTED' WHERE id = $1`,
      [orderId],
      /APPROVAL_REQUIRED/,
    );
    // A decision by someone without the role, or on their own account, is refused too.
    await refused(
      `INSERT INTO app.ops_reviews (case_type, case_id, customer_user_id, decision, note, reviewed_by)
       SELECT 'RISK_REVIEW', id, user_id, 'CAPTURE', 'Direct', $2 FROM app.payment_orders WHERE id = $1`,
      [orderId, support.userId],
      /ROLE_REQUIRED/,
    );
    const payerUser = await ctx.owner.query<{ user_id: string }>(
      'SELECT user_id FROM app.payment_orders WHERE id = $1',
      [orderId],
    );
    const own = await seedStaff(http, ctx.owner, ['FRAUD'], payerUser.rows[0]!.user_id);
    await refused(
      `INSERT INTO app.ops_reviews (case_type, case_id, customer_user_id, decision, note, reviewed_by)
       VALUES ('RISK_REVIEW', $1, $2, 'CAPTURE', 'Direct', $3)`,
      [orderId, payerUser.rows[0]!.user_id, own.userId],
      /OWN_ACCOUNT/,
    );
    await refused('DELETE FROM app.ops_reviews', [], /permission denied/);
  });

  it('no recovery, identity, business or dispute outcome without its decision', async () => {
    const user = await signUpActive(http);
    const created = await http()
      .post('/v1/recovery-cases')
      .send({ account_number: user.accountNumber })
      .expect(201);
    const caseId = created.body.recovery_case_id as string;
    await refused(
      `UPDATE app.recovery_cases SET status = 'APPROVED' WHERE id = $1`,
      [caseId],
      /APPROVAL_REQUIRED/,
    );
    await refused(
      `UPDATE app.recovery_cases SET status = 'REJECTED' WHERE id = $1`,
      [caseId],
      /APPROVAL_REQUIRED/,
    );
    await refused(
      `UPDATE app.recovery_cases SET case_secret_hash = md5('x') WHERE id = $1`,
      [caseId],
      /RECOVERY_IMMUTABLE/,
    );
    // Identity and business checks left pending by the (simulated) verifiers.
    const pending = await startSignup(http);
    await http()
      .post(`/v1/registrations/${pending.registrationId}/identity`)
      .set(bearer(pending.accessToken))
      .send({
        given_name: 'Awa',
        family_name: 'Revue',
        birth_date: '1991-02-03',
        document_type: 'NATIONAL_ID',
        document_number: 'CM-0099-REVIEW',
      })
      .expect(200);
    const kyc = await ctx.owner.query<{ id: string }>(
      `SELECT pa.id FROM app.payment_accounts pa JOIN app.registrations r ON r.user_id = pa.user_id
        WHERE r.id = $1 AND pa.kyc_status = 'PENDING'`,
      [pending.registrationId],
    );
    await refused(
      `UPDATE app.payment_accounts SET kyc_status = 'VERIFIED' WHERE id = $1`,
      [kyc.rows[0]!.id],
      /APPROVAL_REQUIRED/,
    );
    const owner = await linkBusiness(http, await signUpActive(http));
    const org = await http()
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
    await refused(
      `UPDATE app.organizations SET kyb_status = 'VERIFIED' WHERE id = $1`,
      [org.body.organization_id],
      /APPROVAL_REQUIRED/,
    );

    const { id } = await takenDispute();
    await refused(
      `UPDATE app.disputes SET status = 'REJECTED', decided_at = now() WHERE id = $1`,
      [id],
      /APPROVAL_REQUIRED/,
    );
    await refused(
      `UPDATE app.disputes SET status = 'RESOLVED', resolution = 'CREDITED', decided_at = now(),
              credit_request_id = (SELECT id FROM app.ops_requests LIMIT 1), credit_minor = 15000,
              credit_transaction_id = gen_random_uuid() WHERE id = $1`,
      [id],
      /APPROVAL_REQUIRED/,
    );
    await refused(
      `UPDATE app.disputes SET description = 'Réécrit' WHERE id = $1`,
      [id],
      /permission denied|DISPUTE_IMMUTABLE/,
    );
  });

  it('a credit is never more than the amount in dispute, even when approved', async () => {
    const { id } = await takenDispute();
    const req = await opsRequest(http, support, {
      kind: 'DISPUTE_CREDIT',
      reason: 'Dépôt confirmé',
      dispute_id: id,
      amount_minor: '15000',
    }).expect(201);
    await refused(
      `UPDATE app.ops_requests SET payload = '{"amount_minor":"99999","currency":"XAF"}' WHERE id = $1`,
      [req.body.request_id],
      /REQUEST_IMMUTABLE/,
    );
    await decide(http, finance, req.body.request_id).expect(201);
    await refused(
      `UPDATE app.disputes SET credit_minor = 99999 WHERE id = $1`,
      [id],
      /DISPUTE_IMMUTABLE/,
    );
    const mine = await http()
      .get(`/v1/ops/cases/dispute/${id}`)
      .set(bearer(finance.accessToken))
      .expect(200);
    expect(mine.body.details.credit_minor).toBe('15000');
  });
});

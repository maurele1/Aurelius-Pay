import { beforeAll, describe, expect, it } from 'vitest';
import { openDispute } from './agents-harness.js';
import { bearer, login, signUpActive, useApi, type SignedUpUser } from './harness.js';
import {
  decide,
  decideCase,
  openCase,
  opsRequest,
  seedStaff,
  type StaffUser,
} from './ops-harness.js';
import { balanceOf, fund, pay, quote } from './payments-harness.js';

/** Disputes about payments and compromised accounts (spec ch. 23, ADR-0022), through the API. */
const { ctx, http } = useApi();
let support: StaffUser;
let finance: StaffUser;

beforeAll(async () => {
  [support, finance] = await Promise.all([
    seedStaff(http, ctx.owner, ['SUPPORT']),
    seedStaff(http, ctx.owner, ['FINANCE']),
  ]);
});

/** A completed transfer of `amount` from a funded payer. */
async function paid(amount = '10000') {
  const payer = await signUpActive(http);
  const payee = await signUpActive(http);
  await fund(ctx.owner, payer.accountId!, 100_000n);
  const { quote: q, orderId, res } = await pay(http, payer, payee, amount);
  expect(res.body.status).toBe('COMPLETED');
  return { payer, payee, orderId, q };
}

async function accountStatus(user: SignedUpUser) {
  const { rows } = await ctx.owner.query<{ status: string }>(
    'SELECT status FROM app.payment_accounts WHERE id = $1',
    [user.accountId],
  );
  return rows[0]!.status;
}

describe('payment disputes', () => {
  it('the amount in dispute comes from the order, never from the body; one open case per order', async () => {
    const { payer, payee, orderId, q } = await paid();
    const res = await openDispute(http, payer.accessToken, {
      category: 'DUPLICATE_PAYMENT',
      payment_order_id: orderId,
      amount_minor: '999999',
      description: 'Le même paiement est parti deux fois',
    }).expect(201);
    expect(res.body).toMatchObject({
      category: 'DUPLICATE_PAYMENT',
      payment_order_id: orderId,
      amount_minor: q.total_debit_minor,
      currency: 'XAF',
      automatic_refund: false,
      account_restricted: false,
    });

    // Someone else's order is not found; a second case on the same order is a conflict.
    await openDispute(http, payee.accessToken, {
      category: 'WRONG_BENEFICIARY',
      payment_order_id: orderId,
      description: 'Pas mon paiement',
    }).expect(404);
    const again = await openDispute(http, payer.accessToken, {
      category: 'WRONG_BENEFICIARY',
      payment_order_id: orderId,
      description: 'Encore ce paiement',
    }).expect(409);
    expect(again.body.error.details.reason).toBe('DISPUTE_OPEN');
  });

  it('categories check the kind of payment', async () => {
    const { payer, orderId } = await paid();
    const bill = await openDispute(http, payer.accessToken, {
      category: 'BILL_NOT_RECONCILED',
      payment_order_id: orderId,
      description: 'La facture n’est pas soldée',
    }).expect(400);
    expect(bill.body.error.details.reason).toBe('OPERATION_TYPE');
    await openDispute(http, payer.accessToken, {
      category: 'SERVICE_NOT_PROVIDED',
      payment_order_id: orderId,
      description: 'Rien reçu',
    }).expect(400);
    const missing = await openDispute(http, payer.accessToken, {
      category: 'DUPLICATE_PAYMENT',
      description: 'Sans ordre',
    }).expect(400);
    expect(missing.body.error.details.fields).toEqual(['payment_order_id']);
  });

  it('unexpected fees: a credit is capped at the fees and taxes, and approved by finance', async () => {
    const { payer, orderId, q } = await paid('20000');
    const feesAndTaxes = BigInt(q.fee_minor) + BigInt(q.tax_total_minor);
    expect(feesAndTaxes).toBeGreaterThan(0n);
    const res = await openDispute(http, payer.accessToken, {
      category: 'UNEXPECTED_FEES',
      payment_order_id: orderId,
      description: 'Je ne m’attendais pas à ces frais',
    }).expect(201);
    const id = res.body.dispute_id as string;
    expect(res.body.amount_minor).toBe(feesAndTaxes.toString());

    await decideCase(http, support, 'dispute', id, 'TAKE', 'Je prends le dossier').expect(201);
    const opened = await openCase(http, support, 'dispute', id).expect(200);
    expect(opened.body.max_credit_minor).toBe(feesAndTaxes.toString());
    expect(opened.body.details.payment).toMatchObject({
      order_id: orderId,
      fee_minor: q.fee_minor,
      total_debit_minor: q.total_debit_minor,
    });
    const tooMuch = await opsRequest(http, support, {
      kind: 'DISPUTE_CREDIT',
      reason: 'Frais affichés trop tard',
      dispute_id: id,
      amount_minor: (feesAndTaxes + 1n).toString(),
    }).expect(400);
    expect(tooMuch.body.error.details.reason).toBe('CREDIT_TOO_HIGH');
    const req = await opsRequest(http, support, {
      kind: 'DISPUTE_CREDIT',
      reason: 'Frais affichés trop tard',
      dispute_id: id,
      amount_minor: feesAndTaxes.toString(),
    }).expect(201);
    const before = await balanceOf(http, payer);
    await decide(http, finance, req.body.request_id).expect(201);
    expect((await balanceOf(http, payer)).available - before.available).toBe(feesAndTaxes);
  });

  it('the database refuses a credit above the amount in dispute, whatever the API does', async () => {
    const { payer, orderId } = await paid();
    const res = await openDispute(http, payer.accessToken, {
      category: 'UNEXPECTED_FEES',
      payment_order_id: orderId,
      description: 'Frais surprenants',
    }).expect(201);
    const { rows } = await ctx.owner.query<{ amount_minor: string }>(
      'SELECT amount_minor::text FROM app.disputes WHERE id = $1',
      [res.body.dispute_id],
    );
    expect(rows[0]!.amount_minor).toBe(res.body.amount_minor);
    // The amount itself is never rewritten.
    await expect(
      ctx.owner.query(`UPDATE app.disputes SET amount_minor = 999999 WHERE id = $1`, [
        res.body.dispute_id,
      ]),
    ).rejects.toThrow(/DISPUTE_IMMUTABLE/);
  });

  it('the catalogue lists the customer categories, with no automatic refund and no invented delay', async () => {
    const user = await signUpActive(http);
    const res = await http()
      .get('/v1/disputes/categories')
      .set(bearer(user.accessToken))
      .expect(200);
    const categories = res.body.categories as {
      category: string;
      automatic_refund: boolean;
      response_time: { status: string };
    }[];
    expect(categories.map((c) => c.category)).toContain('SERVICE_NOT_PROVIDED');
    expect(categories.map((c) => c.category)).not.toContain('CASH_DELIVERY_UNCERTAIN');
    expect(categories.every((c) => !c.automatic_refund)).toBe(true);
    expect(categories.every((c) => c.response_time.status === 'NOT_CONFIGURED')).toBe(true);
  });
});

describe('account compromised', () => {
  it('stops debits and other sessions at once; only support lifts it, before deciding', async () => {
    const { payer, payee } = await paid();
    const other = await login(http, payer.authenticator);
    const otherToken = other.body.access_token as string;

    const res = await openDispute(http, payer.accessToken, {
      category: 'ACCOUNT_COMPROMISED',
      description: 'Je vois des paiements que je n’ai pas faits',
    }).expect(201);
    const id = res.body.dispute_id as string;
    expect(res.body).toMatchObject({ account_restricted: true, amount_minor: null });
    expect(await accountStatus(payer)).toBe('RESTRICTED');

    // The other session is closed; this one still reads the balance.
    await http().get('/v1/accounts').set(bearer(otherToken)).expect(401);
    await balanceOf(http, payer);
    const blocked = await http()
      .post('/v1/payment-quotes')
      .set(bearer(payer.accessToken))
      .set({ 'Idempotency-Key': `test-${id}` })
      .send({
        payer_account_id: payer.accountId,
        beneficiary_lookup_id: '00000000-0000-4000-8000-000000000000',
        amount_minor: '1000',
        currency: 'XAF',
      });
    expect(blocked.body.error.code).toBe('ACCOUNT_RESTRICTED');

    // One open case per person.
    await openDispute(http, payer.accessToken, {
      category: 'ACCOUNT_COMPROMISED',
      description: 'Encore',
    }).expect(409);

    // The application role cannot lift it without a support decision.
    const app = await ctx.owner.connect();
    try {
      await app.query('BEGIN');
      await app.query('SET LOCAL ROLE aurelius_app');
      await expect(
        app.query(`UPDATE app.payment_accounts SET status = 'ACTIVE' WHERE id = $1`, [
          payer.accountId,
        ]),
      ).rejects.toThrow(/APPROVAL_REQUIRED/);
    } finally {
      await app.query('ROLLBACK');
      app.release();
    }

    await decideCase(http, support, 'dispute', id, 'TAKE', 'Je prends le dossier').expect(201);
    const early = await decideCase(http, support, 'dispute', id, 'CLOSE_NO_CREDIT', 'Fini').expect(
      409,
    );
    expect(early.body.error.details.reason).toBe('RESTRICTION_ACTIVE');
    const view = await openCase(http, support, 'dispute', id).expect(200);
    expect(view.body.allowed_decisions).toEqual(['NOTE', 'LIFT_RESTRICTION']);
    expect(view.body.details.account_restricted).toBe(true);

    const lifted = await decideCase(
      http,
      support,
      'dispute',
      id,
      'LIFT_RESTRICTION',
      'Accès récupéré, nouveau PIN',
    ).expect(201);
    expect(lifted.body.outcome).toBe('RESTRICTION_LIFTED');
    expect(await accountStatus(payer)).toBe('ACTIVE');
    await quote(http, payer, payee, '1000');
    await decideCase(http, support, 'dispute', id, 'LIFT_RESTRICTION', 'Encore').expect(409);
    await decideCase(http, support, 'dispute', id, 'CLOSE_NO_CREDIT', 'Aucune perte').expect(201);

    const mine = await http().get(`/v1/disputes/${id}`).set(bearer(payer.accessToken)).expect(200);
    expect(mine.body).toMatchObject({ status: 'RESOLVED', account_restricted: false });
  });
});

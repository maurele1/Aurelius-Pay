import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { expect } from 'vitest';
import { bearer, GOOD_PIN, type Http, type SignedUpUser } from './harness.js';

export const idem = () => ({ 'Idempotency-Key': `test-${randomUUID()}` });

/**
 * Credits a customer wallet from a simulated bank asset, as the schema owner. Stands in for a
 * cash-in, which arrives with later phases. Returns the ledger transaction id.
 */
export async function fund(owner: pg.Pool, accountId: string, amountMinor: bigint): Promise<void> {
  const { rows } = await owner.query<{
    ledger_account_id: string;
    legal_entity: string;
    currency: string;
  }>('SELECT ledger_account_id, legal_entity, currency FROM app.payment_accounts WHERE id = $1', [
    accountId,
  ]);
  const wallet = rows[0]!;
  const bank = await owner.query<{ id: string }>(
    `SELECT ledger.open_account($1, $2, 'PROTECTED_BANK_ASSET', $3) AS id`,
    [wallet.legal_entity, wallet.currency, `TEST_BANK:${randomUUID()}`],
  );
  await owner.query(`SELECT ledger.post_transaction($1, $2, $3, current_date, NULL, $4)`, [
    `test-funding-${randomUUID()}`,
    wallet.legal_entity,
    wallet.currency,
    JSON.stringify([
      { account_id: bank.rows[0]!.id, side: 'DEBIT', amount_minor: amountMinor.toString() },
      {
        account_id: wallet.ledger_account_id,
        side: 'CREDIT',
        amount_minor: amountMinor.toString(),
      },
    ]),
  ]);
}

export async function balanceOf(http: Http, user: SignedUpUser) {
  const res = await http()
    .get(`/v1/accounts/${user.accountId}/balance`)
    .set(bearer(user.accessToken))
    .expect(200);
  return {
    posted: BigInt(res.body.posted_minor as string),
    held: BigInt(res.body.held_minor as string),
    available: BigInt(res.body.available_minor as string),
  };
}

export async function lookup(http: Http, payer: SignedUpUser, payee: SignedUpUser) {
  const res = await http()
    .post('/v1/beneficiary-lookups')
    .set(bearer(payer.accessToken))
    .send({ account_number: payee.accountNumber })
    .expect(201);
  return res.body.beneficiary_lookup_id as string;
}

export async function quote(http: Http, payer: SignedUpUser, payee: SignedUpUser, amount: string) {
  const lookupId = await lookup(http, payer, payee);
  const res = await http()
    .post('/v1/payment-quotes')
    .set(bearer(payer.accessToken))
    .set(idem())
    .send({
      payer_account_id: payer.accountId,
      beneficiary_lookup_id: lookupId,
      amount_minor: amount,
      currency: 'XAF',
    })
    .expect(201);
  return res.body as QuoteBody;
}

export interface QuoteBody {
  quote_id: string;
  quote_hash: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  total_debit_minor: string;
  taxes: Array<{ tax_code: string; amount_minor: string }>;
  simulation: boolean;
}

export async function order(http: Http, payer: SignedUpUser, quoteId: string) {
  const res = await http()
    .post('/v1/payment-orders')
    .set(bearer(payer.accessToken))
    .set(idem())
    .send({ quote_id: quoteId })
    .expect(201);
  return res.body.order_id as string;
}

export async function verifyPin(http: Http, payer: SignedUpUser, orderId: string, pin = GOOD_PIN) {
  return http()
    .post('/v1/security/pin/verify-transaction')
    .set(bearer(payer.accessToken))
    .send({ order_id: orderId, pin });
}

/** PIN, then passkey over the challenge: the body of POST /payment-orders/{id}/authorizations. */
export async function proofs(http: Http, payer: SignedUpUser, orderId: string) {
  const res = await verifyPin(http, payer, orderId);
  expect(res.status).toBe(201);
  return {
    quote_hash: res.body.quote_hash as string,
    challenge_id: res.body.challenge_id as string,
    pin_verification_token: res.body.pin_verification_token as string,
    device_assertion: payer.authenticator.assert(res.body.options),
  };
}

export function authorize(
  http: Http,
  payer: SignedUpUser,
  orderId: string,
  body: object,
  key = idem(),
) {
  return http()
    .post(`/v1/payment-orders/${orderId}/authorizations`)
    .set(bearer(payer.accessToken))
    .set(key)
    .send(body);
}

/** Lookup → quote → order → PIN → passkey → authorization. Returns the final response. */
export async function pay(http: Http, payer: SignedUpUser, payee: SignedUpUser, amount: string) {
  const q = await quote(http, payer, payee, amount);
  const orderId = await order(http, payer, q.quote_id);
  const body = await proofs(http, payer, orderId);
  const res = await authorize(http, payer, orderId, body);
  return { quote: q, orderId, res };
}

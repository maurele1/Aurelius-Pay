import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  type CardChargeback,
  type FundingNotice,
  signFundingMessage,
  signFundingNotice,
} from '../../../services/api/src/funding/funding.connector.js';
import { bearer, FUNDING_KEY, type Http, type SignedUpUser } from './harness.js';
import { idem } from './payments-harness.js';

/** Test-only: opens (or closes) a funding method as the schema owner, as a migration could. */
export async function setMethod(owner: pg.Pool, method: string, enabled: boolean, country = 'CM') {
  await owner.query(
    'UPDATE app.funding_methods SET enabled = $3 WHERE country = $1 AND method = $2',
    [country, method, enabled],
  );
}

export const PHONE = '+237670000012';

export function topupQuote(
  http: Http,
  user: SignedUpUser,
  amount: string,
  method = 'MTN_MOMO',
  phone = PHONE,
) {
  return http()
    .post('/v1/wallet-topups')
    .set(bearer(user.accessToken))
    .set(idem())
    .send({
      payment_account_id: user.accountId,
      method,
      amount_minor: amount,
      // A card has no paying number (ADR-0030).
      ...(method === 'CARD' ? {} : { payer_phone: phone }),
    });
}

export function topupStart(http: Http, user: SignedUpUser, id: string) {
  return http().post(`/v1/wallet-topups/${id}/start`).set(bearer(user.accessToken)).set(idem());
}

/** A started top-up: its id, reference and the total the payer approves. */
export async function startedTopup(
  http: Http,
  user: SignedUpUser,
  amount: string,
  method = 'MTN_MOMO',
) {
  const q = await topupQuote(http, user, amount, method).expect(201);
  const s = await topupStart(http, user, q.body.wallet_topup_id).expect(200);
  return s.body as {
    wallet_topup_id: string;
    reference: string;
    total_minor: string;
    currency: string;
    method: string;
    provider_reference: string;
    principal_minor: string;
    hosted_page_url: string | null;
  };
}

/** SIMULATION: the provider's signed notice about a top-up. */
export function notify(
  http: Http,
  t: {
    reference: string;
    total_minor: string;
    currency: string;
    method: string;
    provider_reference?: string | null;
  },
  over: Partial<FundingNotice> = {},
  key = Buffer.from(FUNDING_KEY, 'base64'),
) {
  const notice: FundingNotice = {
    notice_id: `N-${randomUUID()}`,
    method: t.method as FundingNotice['method'],
    reference: t.reference,
    provider_reference: t.provider_reference ?? `PROV-${t.reference}`,
    status: 'SUCCEEDED',
    currency: t.currency,
    amount_minor: t.total_minor,
    ...over,
  };
  return http()
    .post('/v1/simulated-funding/notices')
    .set('X-Simulated-Funding-Signature', signFundingNotice(key, notice))
    .send(notice);
}

/** SIMULATION: the card acquirer's signed chargeback of a credited card top-up (ADR-0030). */
export function chargeback(
  http: Http,
  t: { reference: string; total_minor: string; currency: string; provider_reference: string },
  over: Partial<CardChargeback> = {},
  key = Buffer.from(FUNDING_KEY, 'base64'),
) {
  const cb: CardChargeback = {
    chargeback_id: `CB-${randomUUID()}`,
    method: 'CARD',
    reference: t.reference,
    provider_reference: t.provider_reference,
    currency: t.currency,
    amount_minor: t.total_minor,
    reason_code: 'FRAUD_4837',
    ...over,
  };
  return http()
    .post('/v1/simulated-funding/chargebacks')
    .set('X-Simulated-Funding-Signature', signFundingMessage(key, cb))
    .send(cb);
}

/** SIMULATION: a corridor partner's signed request (ADR-0031), signed over {route, ...body}. */
export function partnerPost(
  http: Http,
  path: string,
  body: Record<string, unknown>,
  key = Buffer.from(FUNDING_KEY, 'base64'),
) {
  const signature = signFundingMessage(key, { route: `POST ${path}`, ...body });
  return http().post(`/v1${path}`).set('X-Simulated-Funding-Signature', signature).send(body);
}

/** A partner quote for an EUR → XAF transfer to an AP account (the partner declares the rate). */
export function inboundQuote(
  http: Http,
  accountNumber: string,
  over: Record<string, unknown> = {},
) {
  return partnerPost(http, '/simulated-corridor/inbound-quotes', {
    partner_transfer_id: `PT-${randomUUID()}`,
    account_number: accountNumber,
    receive_currency: 'XAF',
    receive_amount_minor: '65595',
    source_currency: 'EUR',
    source_amount_minor: '10000',
    partner_fee_minor: '300',
    fx_rate: '655.957',
    sender_name: 'Jean-Paul Mbarga',
    sender_country: 'FR',
    purpose: 'FAMILY_SUPPORT',
    ...over,
  });
}

export function inboundConfirm(
  http: Http,
  q: { inbound_transfer_id: string; partner_transfer_id: string },
  proof = 'BEAC-FX-PROOF-1',
) {
  return partnerPost(http, `/simulated-corridor/inbound-quotes/${q.inbound_transfer_id}/confirm`, {
    partner_transfer_id: q.partner_transfer_id,
    fx_proof_reference: proof,
  });
}

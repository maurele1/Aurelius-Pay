import { expect } from 'vitest';
import { signSettlement } from '../../../services/api/src/agents/simulated-bank.js';
import { createOrg, linkBusiness, type BusinessUser } from './business-harness.js';
import { FakeAuthenticator } from './fake-authenticator.js';
import {
  BANK_KEY,
  bearer,
  GOOD_PIN,
  type Http,
  signUpActive,
  type SignedUpUser,
} from './harness.js';
import { idem } from './payments-harness.js';

/** Origin of the agent app's simulated passkey (apps/agent-mobile), outside production only. */
export const AGENT_ORIGIN = 'aurelius-sim://agent-mobile';

export interface AgentUser extends SignedUpUser {
  agentToken: string;
  agentAuthenticator: FakeAuthenticator;
}

/** The device-link flow for the agent app: the customer app shows a code, the agent phone redeems it. */
export async function linkAgent(http: Http, user: SignedUpUser): Promise<AgentUser> {
  const link = await http()
    .post('/v1/auth/device-links')
    .set(bearer(user.accessToken))
    .send({ audience: 'AGENT' })
    .expect(201);
  expect(link.body.audience).toBe('AGENT');
  const redeemed = await http()
    .post('/v1/auth/device-links/redeem')
    .send({ code: link.body.code })
    .expect(200);
  const token = redeemed.body.link_token as string;
  const authenticator = new FakeAuthenticator('localhost', AGENT_ORIGIN);
  const opts = await http()
    .post('/v1/auth/passkeys/registration-options')
    .set(bearer(token))
    .expect(200);
  const done = await http()
    .post('/v1/auth/passkeys/register')
    .set(bearer(token))
    .send({
      challenge_id: opts.body.challenge_id,
      credential: authenticator.attest(opts.body.options),
    })
    .expect(201);
  return {
    ...user,
    agentToken: done.body.session.access_token as string,
    agentAuthenticator: authenticator,
  };
}

export interface AgentShop {
  owner: BusinessUser & AgentUser;
  orgId: string;
  pointId: string;
}

/** A verified organization with a SIMULATED agent licence and one agent point. */
export async function agentShop(http: Http, name = 'Agent Akwa SARL'): Promise<AgentShop> {
  const business = await linkBusiness(http, await signUpActive(http));
  const org = await createOrg(http, business, name);
  const profile = await http()
    .post(`/v1/organizations/${org.organization_id}/agent-profile`)
    .set(bearer(business.businessToken))
    .expect(201);
  expect(profile.body).toMatchObject({ status: 'ACTIVE', licence_simulation: true });
  const pointId = await createPoint(http, business, org.organization_id);
  const owner = { ...business, ...(await linkAgent(http, business)) };
  return { owner, orgId: org.organization_id, pointId };
}

export async function createPoint(
  http: Http,
  owner: BusinessUser,
  orgId: string,
  name = 'Point Akwa',
) {
  const res = await http()
    .post(`/v1/organizations/${orgId}/locations`)
    .set(bearer(owner.businessToken))
    .send({
      name,
      address: 'Rue Joss, Akwa',
      city: 'Douala',
      services: ['CASH'],
      opening_hours: 'Lun-Sam 8h-19h',
    })
    .expect(201);
  return res.body.location_id as string;
}

export function requestLiquidity(http: Http, user: AgentUser, orgId: string, amount: string) {
  return http()
    .post('/v1/liquidity-requests')
    .set(bearer(user.agentToken))
    .set(idem())
    .send({ organization_id: orgId, kind: 'ELECTRONIC', amount_minor: amount });
}

let settlementSeq = 0;
/** SIMULATION: the simulated bank's signed notice that a transfer arrived. */
export function bankSettles(
  http: Http,
  transferReference: string,
  amount: string,
  opts: { settlementReference?: string; key?: string; currency?: string } = {},
) {
  const notice = {
    settlement_reference: opts.settlementReference ?? `SIMBANK-${Date.now()}-${++settlementSeq}`,
    transfer_reference: transferReference,
    currency: opts.currency ?? 'XAF',
    amount_minor: amount,
  };
  return http()
    .post('/v1/simulated-bank/settlements')
    .set(
      'X-Simulated-Bank-Signature',
      signSettlement(Buffer.from(opts.key ?? BANK_KEY, 'base64'), notice),
    )
    .send(notice);
}

/** Buys float: a liquidity request settled by the simulated bank. */
export async function fundFloat(http: Http, user: AgentUser, orgId: string, amount: string) {
  const req = await requestLiquidity(http, user, orgId, amount);
  expect(req.status).toBe(201);
  const settled = await bankSettles(http, req.body.bank_transfer.transfer_reference, amount);
  expect(settled.body).toMatchObject({ outcome: 'CREDITED' });
  return req.body.liquidity_request_id as string;
}

export async function floatOf(http: Http, owner: BusinessUser, orgId: string) {
  const res = await http()
    .get(`/v1/organizations/${orgId}/agent-profile`)
    .set(bearer(owner.businessToken))
    .expect(200);
  return BigInt(res.body.float.available_minor as string);
}

export async function openTill(
  http: Http,
  operator: AgentUser,
  pointId: string,
  opening = '50000',
) {
  const res = await http()
    .post('/v1/agent-tills')
    .set(bearer(operator.agentToken))
    .send({ agent_point_id: pointId, opening_count_minor: opening })
    .expect(201);
  return res.body.till_id as string;
}

export function depositQuote(
  http: Http,
  operator: AgentUser,
  tillId: string,
  customer: SignedUpUser,
  amount: string,
) {
  return http()
    .post('/v1/cash-deposit-quotes')
    .set(bearer(operator.agentToken))
    .set(idem())
    .send({ till_id: tillId, account_number: customer.accountNumber, amount_minor: amount });
}

export function verifyDepositPin(http: Http, operator: AgentUser, quoteId: string, pin = GOOD_PIN) {
  return http()
    .post(`/v1/cash-deposit-quotes/${quoteId}/pin-verifications`)
    .set(bearer(operator.agentToken))
    .send({ pin });
}

export async function depositProofs(http: Http, operator: AgentUser, quoteId: string) {
  const res = await verifyDepositPin(http, operator, quoteId);
  expect(res.status).toBe(201);
  return {
    kind: 'DEPOSIT',
    cash_deposit_quote_id: quoteId,
    quote_hash: res.body.quote_hash as string,
    challenge_id: res.body.challenge_id as string,
    pin_verification_token: res.body.pin_verification_token as string,
    device_assertion: operator.agentAuthenticator.assert(res.body.options),
    cash_counted: true,
  };
}

export function postDeposit(http: Http, operator: AgentUser, body: object, key = idem()) {
  return http().post('/v1/cash-operations').set(bearer(operator.agentToken)).set(key).send(body);
}

/** Quote, PIN, passkey, deposit: returns the response of POST /cash-operations. */
export async function deposit(
  http: Http,
  operator: AgentUser,
  tillId: string,
  customer: SignedUpUser,
  amount: string,
) {
  const q = await depositQuote(http, operator, tillId, customer, amount);
  expect(q.status).toBe(201);
  const quoteId = q.body.cash_deposit_quote_id as string;
  return postDeposit(http, operator, await depositProofs(http, operator, quoteId));
}

import { expect } from 'vitest';
import { createLocation, createOrg, linkBusiness, type BusinessUser } from './business-harness.js';
import { bearer, GOOD_PIN, type Http, signUpActive, type SignedUpUser } from './harness.js';
import { createSale, lookupLink, payLookup } from './invoices-harness.js';
import { fund, idem } from './payments-harness.js';
import type pg from 'pg';

/** An organization with a selling location, and a customer who paid it `amount`. */
export async function paidShop(
  http: Http,
  owner: pg.Pool,
  amount: string,
  name = 'Rembourse SARL',
) {
  const shopOwner = await linkBusiness(http, await signUpActive(http));
  const org = await createOrg(http, shopOwner, name);
  const locationId = await createLocation(http, shopOwner, org.organization_id);
  const customer = await signUpActive(http);
  await fund(owner, customer.accountId!, 600_000n);
  const orderId = await payCustomer(
    http,
    shopOwner,
    customer,
    org.organization_id,
    locationId,
    amount,
  );
  return { shopOwner, org, locationId, customer, orderId };
}

/** The customer pays a payment request of the shop; returns the completed order id. */
export async function payCustomer(
  http: Http,
  shopOwner: BusinessUser,
  customer: SignedUpUser,
  orgId: string,
  locationId: string,
  amount: string,
) {
  const sale = await createSale(http, shopOwner, orgId, locationId, amount);
  const lookup = await lookupLink(http, customer, sale.payment_link.token).expect(201);
  const paid = await payLookup(http, customer, lookup.body.beneficiary_lookup_id as string, amount);
  expect(paid.res.status).toBe(201);
  return paid.orderId;
}

export function refundQuote(
  http: Http,
  user: BusinessUser,
  orderId: string,
  amount: string,
  reason = 'Article retourné',
) {
  return http()
    .post(`/v1/payment-orders/${orderId}/refund-quotes`)
    .set(bearer(user.businessToken))
    .set(idem())
    .send({ amount_minor: amount, reason });
}

export function refundOrder(http: Http, user: BusinessUser, quoteId: string) {
  return http()
    .post('/v1/refund-orders')
    .set(bearer(user.businessToken))
    .set(idem())
    .send({ refund_quote_id: quoteId });
}

/** Quote then order: returns the refund order id. */
export async function prepareRefund(
  http: Http,
  user: BusinessUser,
  orderId: string,
  amount: string,
) {
  const q = await refundQuote(http, user, orderId, amount);
  expect(q.status).toBe(201);
  const o = await refundOrder(http, user, q.body.refund_quote_id as string);
  expect(o.status).toBe(201);
  return o.body.refund_order_id as string;
}

export function verifyRefundPin(http: Http, user: BusinessUser, refundId: string, pin = GOOD_PIN) {
  return http()
    .post(`/v1/refund-orders/${refundId}/pin-verifications`)
    .set(bearer(user.businessToken))
    .send({ pin });
}

/** The approver's PIN, then the passkey of the approver's portal session. */
export async function refundProofs(http: Http, user: BusinessUser, refundId: string) {
  const res = await verifyRefundPin(http, user, refundId);
  expect(res.status).toBe(201);
  return {
    quote_hash: res.body.quote_hash as string,
    challenge_id: res.body.challenge_id as string,
    pin_verification_token: res.body.pin_verification_token as string,
    device_assertion: user.businessAuthenticator.assert(res.body.options),
  };
}

export function authorizeRefund(http: Http, user: BusinessUser, refundId: string, body: object) {
  return http()
    .post(`/v1/refund-orders/${refundId}/authorizations`)
    .set(bearer(user.businessToken))
    .set(idem())
    .send(body);
}

export async function approveRefund(http: Http, user: BusinessUser, refundId: string) {
  return authorizeRefund(http, user, refundId, await refundProofs(http, user, refundId));
}

export async function orgBalance(http: Http, user: BusinessUser, orgId: string) {
  const res = await http()
    .get(`/v1/organizations/${orgId}/balance`)
    .set(bearer(user.businessToken))
    .expect(200);
  return BigInt(res.body.available_minor as string);
}

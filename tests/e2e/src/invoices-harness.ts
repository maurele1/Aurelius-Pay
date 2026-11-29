import { randomInt } from 'node:crypto';
import { expect } from 'vitest';
import type { BusinessUser } from './business-harness.js';
import { bearer, type Http, type SignedUpUser } from './harness.js';
import { authorize, idem, order, proofs, type QuoteBody } from './payments-harness.js';

/** A reference nobody else used in this test run (references are unique per issuer). */
export const ref = (prefix = 'CPT', amount?: number) =>
  `${prefix}-${randomInt(1e9)}${amount === undefined ? '' : `-A${amount}`}`;

export async function billerId(http: Http, user: SignedUpUser, code: string): Promise<string> {
  const res = await http().get('/v1/billers').set(bearer(user.accessToken)).expect(200);
  const b = (res.body.billers as Array<{ biller_id: string; code: string }>).find(
    (x) => x.code === code,
  );
  expect(b).toBeDefined();
  return b!.biller_id;
}

export interface InvoiceLookup {
  beneficiary_lookup_id: string;
  display_name: string;
  account_number_masked: string;
  invoice: {
    invoice_id: string;
    kind: string;
    reference: string;
    amount_minor: string;
    paid_minor: string;
    remaining_minor: string;
    allow_partial: boolean;
    status: string;
    payable: boolean;
    simulation: boolean;
  };
}

export async function lookupBill(
  http: Http,
  user: SignedUpUser,
  biller: string,
  reference: string,
): Promise<InvoiceLookup> {
  const res = await http()
    .post('/v1/invoice-lookups')
    .set(bearer(user.accessToken))
    .send({ biller_id: biller, reference })
    .expect(201);
  return res.body as InvoiceLookup;
}

export function lookupLink(http: Http, user: SignedUpUser, token: string) {
  return http()
    .post('/v1/invoice-lookups')
    .set(bearer(user.accessToken))
    .send({ payment_link: token });
}

export function quoteFor(http: Http, payer: SignedUpUser, lookupId: string, amount: string) {
  return http().post('/v1/payment-quotes').set(bearer(payer.accessToken)).set(idem()).send({
    payer_account_id: payer.accountId,
    beneficiary_lookup_id: lookupId,
    amount_minor: amount,
    currency: 'XAF',
  });
}

/** Quote → order → PIN → passkey → authorization for an invoice, a link or a merchant QR. */
export async function payLookup(http: Http, payer: SignedUpUser, lookupId: string, amount: string) {
  const q = await quoteFor(http, payer, lookupId, amount);
  expect(q.status).toBe(201);
  const orderId = await order(http, payer, q.body.quote_id as string);
  const res = await authorize(http, payer, orderId, await proofs(http, payer, orderId));
  return { quote: q.body as QuoteBody & { operation_type: string }, orderId, res };
}

export async function createSale(
  http: Http,
  user: BusinessUser,
  orgId: string,
  locationId: string,
  amount: string,
  extra: Record<string, unknown> = {},
  status = 201,
) {
  const res = await http()
    .post('/v1/invoices')
    .set(bearer(user.businessToken))
    .set(idem())
    .send({
      organization_id: orgId,
      location_id: locationId,
      amount_minor: amount,
      currency: 'XAF',
      label: 'Vente comptoir',
      ...extra,
    })
    .expect(status);
  return res.body as {
    invoice_id: string;
    reference: string;
    status: string;
    payment_link: { token: string; uri: string; expires_at: string };
  };
}

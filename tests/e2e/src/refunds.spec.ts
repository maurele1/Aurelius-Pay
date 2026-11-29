import { describe, expect, it } from 'vitest';
import { createLocation, grant, linkBusiness } from './business-harness.js';
import { bearer, signUpActive, useApi } from './harness.js';
import { balanceOf, idem } from './payments-harness.js';
import {
  approveRefund,
  authorizeRefund,
  orgBalance,
  paidShop,
  payCustomer,
  prepareRefund,
  refundOrder,
  refundProofs,
  refundQuote,
  verifyRefundPin,
} from './refunds-harness.js';

/** Phase 5 part 3 (ADR-0007): refunds of a completed payment, from the Business portal. */
const { ctx, http } = useApi();

describe('refunds', () => {
  it('returns the principal only to the original payer, and says what is not refunded (TC-E05)', async () => {
    const { shopOwner, org, customer, orderId } = await paidShop(http, ctx.owner, '10000');
    const before = (await balanceOf(http, customer)).available;
    const orgBefore = await orgBalance(http, shopOwner, org.organization_id);

    const q = await refundQuote(http, shopOwner, orderId, '4000');
    expect(q.status).toBe(201);
    expect(q.body).toMatchObject({
      original_order_id: orderId,
      principal_minor: '4000',
      fee_minor: '0',
      tax_total_minor: '0',
      total_debit_minor: '4000',
      recipient_credit_minor: '4000',
      requires_second_approver: false,
      // The original fee (1 % = 100) and its tax (10 = 10 %) stay collected.
      original: {
        principal_minor: '10000',
        fee_minor: '100',
        tax_total_minor: '10',
        refunded_minor: '0',
        refundable_minor: '10000',
      },
      not_refunded: { fee_minor: '100', tax_total_minor: '10' },
      simulation: true,
    });
    expect(q.body.recipient.account_number_masked).toMatch(/^AP.. •••• \d{4}$/);

    const o = await refundOrder(http, shopOwner, q.body.refund_quote_id as string);
    expect(o.status).toBe(201);
    expect(o.body).toMatchObject({ status: 'AWAITING_AUTHORIZATION', can_approve: true });
    const refundId = o.body.refund_order_id as string;

    const done = await approveRefund(http, shopOwner, refundId);
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({
      status: 'COMPLETED',
      approved_by_me: true,
      notice_key: 'refund.principal_only',
      original: { refunded_minor: '4000', refundable_minor: '6000' },
    });
    expect((await balanceOf(http, customer)).available).toBe(before + 4000n);
    expect(await orgBalance(http, shopOwner, org.organization_id)).toBe(orgBefore - 4000n);

    // The customer sees the refund received, from the business, and the payment stays completed.
    const activity = await http()
      .get(`/v1/accounts/${customer.accountId}/activity`)
      .set(bearer(customer.accessToken))
      .expect(200);
    const refund = activity.body.items.find((i: { kind: string }) => i.kind === 'REFUND');
    expect(refund).toMatchObject({
      direction: 'IN',
      state: 'COMPLETED',
      amount_minor: '4000',
      order_id: null,
      counterparty: { display_name: 'Rembourse SARL' },
    });
    const payment = await http()
      .get(`/v1/payment-orders/${orderId}`)
      .set(bearer(customer.accessToken))
      .expect(200);
    expect(payment.body.status).toBe('COMPLETED');

    // The till shows what was refunded.
    const collections = await http()
      .get(`/v1/organizations/${org.organization_id}/collections`)
      .set(bearer(shopOwner.businessToken))
      .expect(200);
    expect(
      collections.body.collections.find(
        (c: { payment_reference: string }) => c.payment_reference === orderId,
      ),
    ).toMatchObject({ refunded_minor: '4000' });

    // Never more than what remains refundable.
    const tooMuch = await refundQuote(http, shopOwner, orderId, '6001');
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error.details).toMatchObject({
      fields: ['amount_minor'],
      refundable_minor: '6000',
    });
  });

  it('above 100 000 FCFA, the preparer cannot approve: a second owner or manager does', async () => {
    const { shopOwner, org, customer, orderId } = await paidShop(http, ctx.owner, '150000');
    const manager = await linkBusiness(http, await signUpActive(http));
    await grant(http, shopOwner, org.organization_id, manager, 'MANAGER');

    const q = await refundQuote(http, shopOwner, orderId, '120000');
    expect(q.body.requires_second_approver).toBe(true);
    const refundId = (await refundOrder(http, shopOwner, q.body.refund_quote_id as string)).body
      .refund_order_id as string;

    const own = await verifyRefundPin(http, shopOwner, refundId);
    expect(own.status).toBe(403);
    expect(own.body.error.details).toMatchObject({ reason: 'SECOND_APPROVER_REQUIRED' });
    const seen = await http()
      .get(`/v1/refund-orders/${refundId}`)
      .set(bearer(shopOwner.businessToken))
      .expect(200);
    expect(seen.body).toMatchObject({ prepared_by_me: true, can_approve: false });

    const pending = await http()
      .get(`/v1/organizations/${org.organization_id}/refund-orders?status=AWAITING_AUTHORIZATION`)
      .set(bearer(manager.businessToken))
      .expect(200);
    expect(pending.body.refunds).toHaveLength(1);
    expect(pending.body.refunds[0]).toMatchObject({ refund_order_id: refundId, can_approve: true });

    const before = (await balanceOf(http, customer)).available;
    const done = await approveRefund(http, manager, refundId);
    expect(done.status).toBe(201);
    expect(done.body.status).toBe('COMPLETED');
    expect((await balanceOf(http, customer)).available).toBe(before + 120000n);

    // At the threshold exactly, one person is enough.
    const small = await refundQuote(http, shopOwner, orderId, '30000');
    expect(small.body.requires_second_approver).toBe(false);
  });

  it('a cashier prepares a refund at its location; only an owner or a manager approves it', async () => {
    const { shopOwner, org, locationId, orderId } = await paidShop(http, ctx.owner, '8000');
    const cashier = await linkBusiness(http, await signUpActive(http));
    await grant(http, shopOwner, org.organization_id, cashier, 'CASHIER', locationId);
    const otherLocation = await createLocation(http, shopOwner, org.organization_id, 'Bonapriso');
    const elsewhere = await linkBusiness(http, await signUpActive(http));
    await grant(http, shopOwner, org.organization_id, elsewhere, 'CASHIER', otherLocation);
    const outsider = await linkBusiness(http, await signUpActive(http));

    const refundId = await prepareRefund(http, cashier, orderId, '3000');
    expect((await verifyRefundPin(http, cashier, refundId)).status).toBe(403);
    // Another location's cashier and a stranger do not even learn the payment exists.
    expect((await refundQuote(http, elsewhere, orderId, '1000')).status).toBe(404);
    expect((await refundQuote(http, outsider, orderId, '1000')).status).toBe(404);
    await http()
      .get(`/v1/refund-orders/${refundId}`)
      .set(bearer(elsewhere.businessToken))
      .expect(404);
    await http()
      .get(`/v1/refund-orders/${refundId}`)
      .set(bearer(outsider.businessToken))
      .expect(404);

    const done = await approveRefund(http, shopOwner, refundId);
    expect(done.status).toBe(201);
  });

  it('refuses the customer app, a missing Idempotency-Key, a replayed proof and a wrong PIN', async () => {
    const { shopOwner, customer, orderId } = await paidShop(http, ctx.owner, '5000');
    // The customer session (mobile app) cannot use refund routes.
    await http()
      .post(`/v1/payment-orders/${orderId}/refund-quotes`)
      .set(bearer(customer.accessToken))
      .set(idem())
      .send({ amount_minor: '1000', reason: 'Retour' })
      .expect(403);
    await http()
      .post(`/v1/payment-orders/${orderId}/refund-quotes`)
      .set(bearer(shopOwner.businessToken))
      .send({ amount_minor: '1000', reason: 'Retour' })
      .expect(400);

    const refundId = await prepareRefund(http, shopOwner, orderId, '1000');
    expect((await verifyRefundPin(http, shopOwner, refundId, '000001')).status).toBe(422);
    const proofs = await refundProofs(http, shopOwner, refundId);
    expect((await authorizeRefund(http, shopOwner, refundId, proofs)).status).toBe(201);
    const replay = await authorizeRefund(http, shopOwner, refundId, proofs);
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('AUTHORIZATION_REQUIRED');
    // A completed refund cannot be approved again.
    expect((await verifyRefundPin(http, shopOwner, refundId)).status).toBe(409);
  });

  it('a payment to someone else cannot be refunded by this organization', async () => {
    const a = await paidShop(http, ctx.owner, '5000', 'Boutique A');
    const b = await paidShop(http, ctx.owner, '5000', 'Boutique B');
    expect((await refundQuote(http, b.shopOwner, a.orderId, '1000')).status).toBe(404);
    // Same customer, other shop's payment: still the right organization only.
    const second = await payCustomer(
      http,
      a.shopOwner,
      b.customer,
      a.org.organization_id,
      a.locationId,
      '2000',
    );
    expect((await refundQuote(http, b.shopOwner, second, '1000')).status).toBe(404);
    expect((await refundQuote(http, a.shopOwner, second, '2000')).status).toBe(201);
  });
});

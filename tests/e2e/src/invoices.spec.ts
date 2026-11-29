import { describe, expect, it } from 'vitest';
import { createLocation, createOrg, grant, linkBusiness } from './business-harness.js';
import { bearer, signUpActive, useApi } from './harness.js';
import {
  billerId,
  createSale,
  lookupBill,
  lookupLink,
  payLookup,
  quoteFor,
  ref,
} from './invoices-harness.js';
import { balanceOf, fund } from './payments-harness.js';

/** Phase 5 part 2 (ADR-0006): billers, invoices, payment requests, links and static QR. */
const { ctx, http } = useApi();

async function payer(amount = 200_000n) {
  const user = await signUpActive(http);
  await fund(ctx.owner, user.accountId!, amount);
  return user;
}

describe('billers', () => {
  it('lists the SIMULATED billers, fictional names only, to the customer app only', async () => {
    const user = await signUpActive(http);
    const res = await http().get('/v1/billers').set(bearer(user.accessToken)).expect(200);
    const billers = res.body.billers as Array<{ code: string; simulation: boolean }>;
    expect(billers.map((b) => b.code).sort()).toEqual([
      'SIM_ELECTRICITY',
      'SIM_HEALTH',
      'SIM_RENT',
      'SIM_SCHOOL',
      'SIM_WATER',
    ]);
    expect(billers.every((b) => b.simulation)).toBe(true);
    const biz = await linkBusiness(http, user);
    await http().get('/v1/billers').set(bearer(biz.businessToken)).expect(403);
  });
});

describe('paying a bill', () => {
  it('pays a bill in full through the payment engine; the biller confirmation is a separate state', async () => {
    const user = await payer();
    const elec = await billerId(http, user, 'SIM_ELECTRICITY');
    const reference = ref('CPT', 12000);
    const found = await lookupBill(http, user, elec, reference.toLowerCase());
    expect(found.invoice).toMatchObject({
      kind: 'BILL',
      reference,
      amount_minor: '12000',
      remaining_minor: '12000',
      allow_partial: false,
      status: 'OPEN',
      payable: true,
      simulation: true,
    });
    expect(found.display_name).toBe('Lumière Simulée');

    const { quote, orderId, res } = await payLookup(
      http,
      user,
      found.beneficiary_lookup_id,
      '12000',
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'COMPLETED', operation_type: 'BILL_PAYMENT' });
    // Fictional placeholder pricing for BILL_PAYMENT: 1 % fee, 10 % tax on the fee.
    expect(quote).toMatchObject({ fee_minor: '120', tax_total_minor: '12' });
    expect((await balanceOf(http, user)).available).toBe(200_000n - 12_132n);

    const lines = await ctx.owner.query<{ family: string; side: string; amount_minor: string }>(
      `SELECT a.family, e.side, e.amount_minor FROM ledger.journal_entries e
         JOIN ledger.journal_transactions t ON t.id = e.transaction_id
         JOIN ledger.ledger_accounts a ON a.id = e.account_id
        WHERE t.reference = $1 ORDER BY e.line_no`,
      [`payment:${orderId}`],
    );
    expect(lines.rows).toEqual([
      { family: 'CUSTOMER_LIABILITY', side: 'DEBIT', amount_minor: '12132' },
      { family: 'BUSINESS_LIABILITY', side: 'CREDIT', amount_minor: '12000' },
      { family: 'FEE_REVENUE', side: 'CREDIT', amount_minor: '120' },
      { family: 'TAX_PAYABLE', side: 'CREDIT', amount_minor: '12' },
    ]);

    const invoice = await http()
      .get(`/v1/invoices/${found.invoice.invoice_id}`)
      .set(bearer(user.accessToken))
      .expect(200);
    expect(invoice.body).toMatchObject({ status: 'PAID', paid_minor: '12000', payable: false });
    expect(invoice.body.my_payments).toEqual([
      expect.objectContaining({
        order_id: orderId,
        status: 'COMPLETED',
        biller_confirmation: 'PENDING',
      }),
    ]);
    const outbox = await ctx.owner.query(
      `SELECT topic, payload FROM app.outbox_events WHERE topic = 'invoice.payment_recorded'
        AND payload->>'invoice_id' = $1`,
      [found.invoice.invoice_id],
    );
    expect(outbox.rowCount).toBe(1);
  });

  it('refuses a second payment of the same rent month, found by its reference (TC-D03)', async () => {
    const user = await payer();
    const rent = await billerId(http, user, 'SIM_RENT');
    const reference = ref('LOYER-2026-11', 50000);
    const first = await lookupBill(http, user, rent, reference);
    expect((await payLookup(http, user, first.beneficiary_lookup_id, '50000')).res.status).toBe(
      201,
    );
    // A relative pays the same month again: same reference, same invoice, already paid.
    const relative = await payer();
    const again = await lookupBill(http, relative, rent, reference);
    expect(again.invoice).toMatchObject({ status: 'PAID', payable: false, remaining_minor: '0' });
    const q = await quoteFor(http, relative, again.beneficiary_lookup_id, '50000');
    expect(q.status).toBe(409);
    expect(q.body.error.details).toMatchObject({ reason: 'INVOICE_NOT_PAYABLE', status: 'PAID' });
    // Rent biller sends no confirmation of its own.
    const paid = await ctx.owner.query(
      'SELECT biller_status FROM app.invoice_payments WHERE invoice_id = $1',
      [first.invoice.invoice_id],
    );
    expect(paid.rows).toEqual([{ biller_status: 'NOT_REQUIRED' }]);
  });

  it('applies the partial payment rules: exact amount, partial when allowed, never beyond what is due', async () => {
    const user = await payer();
    const water = await billerId(http, user, 'SIM_WATER');
    const full = await lookupBill(http, user, water, ref('EAU', 8000));
    const short = await quoteFor(http, user, full.beneficiary_lookup_id, '5000');
    expect(short.status).toBe(400);
    expect(short.body.error).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(short.body.error.details).toMatchObject({
      remaining_minor: '8000',
      allow_partial: false,
    });

    const school = await billerId(http, user, 'SIM_SCHOOL');
    const fees = await lookupBill(http, user, school, ref('MATRICULE', 10000));
    expect(fees.invoice.allow_partial).toBe(true);
    expect((await payLookup(http, user, fees.beneficiary_lookup_id, '4000')).res.status).toBe(201);
    const after = await lookupBill(http, user, school, fees.invoice.reference);
    expect(after.invoice).toMatchObject({
      status: 'PARTIALLY_PAID',
      paid_minor: '4000',
      remaining_minor: '6000',
    });
    const over = await quoteFor(http, user, after.beneficiary_lookup_id, '6001');
    expect(over.status).toBe(400);
    expect((await payLookup(http, user, after.beneficiary_lookup_id, '6000')).res.status).toBe(201);
    const done = await ctx.owner.query(
      'SELECT status, paid_minor FROM app.invoices WHERE id = $1',
      [fees.invoice.invoice_id],
    );
    expect(done.rows[0]).toEqual({ status: 'PAID', paid_minor: '10000' });
  });

  it('lets a relative pay a hospital bill without ever seeing the medical details (TC-D02)', async () => {
    const relative = await payer();
    const clinic = await billerId(http, relative, 'SIM_HEALTH');
    const reference = ref('DOSSIER', 15000);
    const found = await lookupBill(http, relative, clinic, reference);
    const paid = await payLookup(http, relative, found.beneficiary_lookup_id, '15000');
    expect(paid.res.status).toBe(201);
    const invoice = await http()
      .get(`/v1/invoices/${found.invoice.invoice_id}`)
      .set(bearer(relative.accessToken))
      .expect(200);
    const receipt = await http()
      .get(`/v1/payment-orders/${paid.orderId}/receipt`)
      .set(bearer(relative.accessToken))
      .expect(200);
    expect(receipt.body).toMatchObject({
      receipt_type: 'FINAL',
      invoice_id: found.invoice.invoice_id,
    });
    for (const body of [found, invoice.body, receipt.body, paid.res.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toMatch(/diagnosis|patient|private_details/i);
    }
    // The details exist, kept for the issuer only.
    const stored = await ctx.owner.query('SELECT private_details FROM app.invoices WHERE id = $1', [
      found.invoice.invoice_id,
    ]);
    expect(stored.rows[0].private_details).toHaveProperty('diagnosis');

    // Paying gives no right to read someone else's invoice they never looked up.
    const stranger = await signUpActive(http);
    await http()
      .get(`/v1/invoices/${found.invoice.invoice_id}`)
      .set(bearer(stranger.accessToken))
      .expect(404);
  });

  it('answers unknown and malformed references, and caps reference lookups', async () => {
    const user = await signUpActive(http);
    const elec = await billerId(http, user, 'SIM_ELECTRICITY');
    const unknown = await http()
      .post('/v1/invoice-lookups')
      .set(bearer(user.accessToken))
      .send({ biller_id: elec, reference: 'UNKNOWN-42' });
    expect(unknown.status).toBe(404);
    const bad = await http()
      .post('/v1/invoice-lookups')
      .set(bearer(user.accessToken))
      .send({ biller_id: elec, reference: '<script>' });
    expect(bad.status).toBe(400);
    for (let i = 0; i < 29; i++) await lookupBill(http, user, elec, ref('CAP'));
    const capped = await http()
      .post('/v1/invoice-lookups')
      .set(bearer(user.accessToken))
      .send({ biller_id: elec, reference: ref('CAP') });
    expect(capped.status).toBe(429);
  });
});

describe('payment requests and signed links', () => {
  async function shop() {
    const owner = await linkBusiness(http, await signUpActive(http));
    const org = await createOrg(http, owner, 'Épicerie Lien SARL');
    const locationId = await createLocation(http, owner, org.organization_id);
    return { owner, org, locationId };
  }

  it('opens a link without debiting, then pays it once as a merchant payment', async () => {
    const { owner, org, locationId } = await shop();
    const sale = await createSale(http, owner, org.organization_id, locationId, '7500');
    expect(sale.payment_link.uri).toBe(`aurelius:pay?v=1&link=${sale.payment_link.token}`);
    // Only an opaque id and a signature: no amount, no name, no reference in the link.
    expect(sale.payment_link.token).not.toContain('7500');
    expect(sale.payment_link.token).not.toContain(sale.reference);

    const user = await payer();
    const before = await balanceOf(http, user);
    const opened = await lookupLink(http, user, sale.payment_link.token).expect(201);
    const twice = await lookupLink(http, user, sale.payment_link.token).expect(201);
    expect(opened.body.invoice).toMatchObject({
      kind: 'SALE',
      amount_minor: '7500',
      payable: true,
      issuer: { verification: 'ISSUED_BY_VERIFIED_ORGANIZATION' },
    });
    expect(await balanceOf(http, user)).toEqual(before);

    const paid = await payLookup(http, user, opened.body.beneficiary_lookup_id as string, '7500');
    expect(paid.res.body).toMatchObject({
      status: 'COMPLETED',
      operation_type: 'MERCHANT_PAYMENT',
    });
    // The second phone that opened the same link cannot pay it again.
    const second = await quoteFor(http, user, twice.body.beneficiary_lookup_id as string, '7500');
    expect(second.status).toBe(409);
    expect(second.body.error.details).toMatchObject({ reason: 'INVOICE_NOT_PAYABLE' });

    const collections = await http()
      .get(`/v1/organizations/${org.organization_id}/collections`)
      .set(bearer(owner.businessToken))
      .expect(200);
    expect(collections.body.collections).toEqual([
      expect.objectContaining({
        payment_reference: paid.orderId,
        amount_minor: '7500',
        location_id: locationId,
        invoice_reference: sale.reference,
        biller_confirmation: 'NOT_REQUIRED',
      }),
    ]);
    const balance = await http()
      .get(`/v1/organizations/${org.organization_id}/balance`)
      .set(bearer(owner.businessToken))
      .expect(200);
    expect(balance.body.available_minor).toBe('7500');
  });

  it('refuses a forged, an altered or an expired link', async () => {
    const { owner, org, locationId } = await shop();
    const sale = await createSale(http, owner, org.organization_id, locationId, '1000');
    const user = await signUpActive(http);
    const token = sale.payment_link.token;
    const altered = token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA');
    await lookupLink(http, user, altered).expect(404);
    await lookupLink(http, user, 'pl1_AAAAAAAAAAAAAAAAAAAAAA.' + 'A'.repeat(43)).expect(404);
    await ctx.owner.query(
      "UPDATE app.payment_links SET expires_at = now() - interval '1 second', created_at = now() - interval '1 hour' WHERE invoice_id = $1",
      [sale.invoice_id],
    );
    const expired = await lookupLink(http, user, token).expect(409);
    expect(expired.body.error.details).toMatchObject({ reason: 'LINK_EXPIRED' });
  });

  it('keeps payment requests to the Business portal and to the right location', async () => {
    const { owner, org, locationId } = await shop();
    const other = await createLocation(http, owner, org.organization_id, 'Bonapriso');
    const cashierUser = await signUpActive(http);
    await grant(http, owner, org.organization_id, cashierUser, 'CASHIER', locationId);
    const cashier = await linkBusiness(http, cashierUser);

    // Customer-app session: refused. Cashier at another location: looks missing.
    await http()
      .post('/v1/invoices')
      .set(bearer(cashierUser.accessToken))
      .set({ 'Idempotency-Key': `test-${Date.now()}-customer` })
      .send({})
      .expect(403);
    await createSale(http, cashier, org.organization_id, other, '1000', {}, 404);
    const mine = await createSale(http, cashier, org.organization_id, locationId, '2000');
    expect(mine.status).toBe('OPEN');
    const theirs = await createSale(http, owner, org.organization_id, other, '3000');

    const seen = await http()
      .get(`/v1/organizations/${org.organization_id}/invoices`)
      .set(bearer(cashier.businessToken))
      .expect(200);
    expect(seen.body.invoices.map((i: { invoice_id: string }) => i.invoice_id)).toEqual([
      mine.invoice_id,
    ]);
    await http()
      .get(`/v1/organizations/${org.organization_id}/invoices?location_id=${other}`)
      .set(bearer(cashier.businessToken))
      .expect(404);
    const all = await http()
      .get(`/v1/organizations/${org.organization_id}/invoices`)
      .set(bearer(owner.businessToken))
      .expect(200);
    expect(all.body.invoices).toHaveLength(2);
    expect(all.body.invoices[0].invoice_id).toBe(theirs.invoice_id);

    // Another organization's member sees nothing.
    const outsider = await linkBusiness(http, await signUpActive(http));
    await http()
      .get(`/v1/organizations/${org.organization_id}/collections`)
      .set(bearer(outsider.businessToken))
      .expect(404);
    // The same reference twice at one issuer is refused.
    await createSale(http, owner, org.organization_id, locationId, '500', {
      reference: 'TICKET-1',
    });
    await createSale(
      http,
      owner,
      org.organization_id,
      locationId,
      '500',
      { reference: 'ticket-1' },
      409,
    );
  });
});

describe('static QR of a location', () => {
  it('names the merchant location only; the customer enters the amount and confirms with the PIN', async () => {
    const owner = await linkBusiness(http, await signUpActive(http));
    const org = await createOrg(http, owner, 'Boulangerie QR SARL');
    const locationId = await createLocation(http, owner, org.organization_id, 'Deido');
    const locations = await http()
      .get(`/v1/organizations/${org.organization_id}/locations`)
      .set(bearer(owner.businessToken))
      .expect(200);
    expect(locations.body.locations[0].qr_uri).toBe(`aurelius:pay?v=1&loc=${locationId}`);

    const user = await payer();
    const found = await http()
      .post('/v1/beneficiary-lookups')
      .set(bearer(user.accessToken))
      .send({ merchant_location_id: locationId })
      .expect(201);
    expect(found.body).toMatchObject({
      display_name: 'Boulangerie QR SARL · Deido',
      merchant: true,
    });
    const paid = await payLookup(http, user, found.body.beneficiary_lookup_id as string, '2500');
    expect(paid.res.body).toMatchObject({
      status: 'COMPLETED',
      operation_type: 'MERCHANT_PAYMENT',
      merchant_location_id: locationId,
    });

    const cashierUser = await signUpActive(http);
    const other = await createLocation(http, owner, org.organization_id, 'Akwa Nord');
    await grant(http, owner, org.organization_id, cashierUser, 'CASHIER', other);
    const cashier = await linkBusiness(http, cashierUser);
    const theirs = await http()
      .get(`/v1/organizations/${org.organization_id}/collections`)
      .set(bearer(cashier.businessToken))
      .expect(200);
    expect(theirs.body.collections).toEqual([]);

    // A merchant is not a favorite: favorites are people.
    await http()
      .post('/v1/favorites')
      .set(bearer(user.accessToken))
      .send({ beneficiary_lookup_id: found.body.beneficiary_lookup_id })
      .expect(404);
    // An unknown or closed location cannot be paid.
    await http()
      .post('/v1/beneficiary-lookups')
      .set(bearer(user.accessToken))
      .send({ merchant_location_id: '00000000-0000-4000-8000-000000000000' })
      .expect(422);
  });
});

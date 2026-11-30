import pg from 'pg';
import { describe, expect, inject, it } from 'vitest';
import {
  BillerConfirmationHandler,
  openUnconfirmedBillItems,
  SimulatedBillerConfirmationConnector,
} from '../../../services/workers/src/biller-confirmation.js';
import { SimulatedNotificationConnector } from '../../../services/workers/src/notification.connector.js';
import { processOutboxBatch } from '../../../services/workers/src/outbox-worker.js';
import { createLocation, createOrg, linkBusiness } from '../../e2e/src/business-harness.js';
import { signUpActive, useApi } from '../../e2e/src/harness.js';
import {
  billerId,
  createSale,
  lookupBill,
  lookupLink,
  payLookup,
  quoteFor,
  ref,
} from '../../e2e/src/invoices-harness.js';
import { authorize, balanceOf, fund, order, proofs } from '../../e2e/src/payments-harness.js';

/** Phase 5 part 2 (ADR-0006): invoices under concurrency, and money versus biller state. */
const { ctx, http } = useApi();
const silent = { info: () => undefined, warn: () => undefined };

async function payer() {
  const user = await signUpActive(http);
  await fund(ctx.owner, user.accountId!, 100_000n);
  return user;
}

/** Quote and order for each payer, then every authorization at the same moment. */
async function raceToPay(
  lookups: Array<{ user: Awaited<ReturnType<typeof payer>>; lookupId: string }>,
  amount: string,
) {
  const prepared = [];
  for (const { user, lookupId } of lookups) {
    const q = await quoteFor(http, user, lookupId, amount);
    expect(q.status).toBe(201);
    const orderId = await order(http, user, q.body.quote_id as string);
    prepared.push({ user, orderId, body: await proofs(http, user, orderId) });
  }
  return Promise.all(prepared.map((p) => authorize(http, p.user, p.orderId, p.body)));
}

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

describe('invoices under concurrency', () => {
  it('two customers paying a bill payable once at the same moment: one payment, no double posting (TC-D01)', async () => {
    const a = await payer();
    const b = await payer();
    const elec = await billerId(http, a, 'SIM_ELECTRICITY');
    const reference = ref('CPT', 9000);
    const la = await lookupBill(http, a, elec, reference);
    const lb = await lookupBill(http, b, elec, reference);
    expect(la.invoice.invoice_id).toBe(lb.invoice.invoice_id);

    const results = await raceToPay(
      [
        { user: a, lookupId: la.beneficiary_lookup_id },
        { user: b, lookupId: lb.beneficiary_lookup_id },
      ],
      '9000',
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(loser.body.error.details).toMatchObject({ reason: 'INVOICE_NOT_PAYABLE' });

    const invoice = await ctx.owner.query(
      `SELECT i.status, i.paid_minor, (SELECT count(*)::int FROM app.invoice_payments WHERE invoice_id = i.id) AS n
         FROM app.invoices i WHERE i.id = $1`,
      [la.invoice.invoice_id],
    );
    expect(invoice.rows[0]).toEqual({ status: 'PAID', paid_minor: '9000', n: 1 });
    const orders = await ctx.owner.query<{ status: string; status_reason: string | null }>(
      'SELECT status, status_reason FROM app.payment_orders WHERE invoice_id = $1 ORDER BY status',
      [la.invoice.invoice_id],
    );
    expect(orders.rows).toEqual([
      { status: 'COMPLETED', status_reason: null },
      { status: 'FAILED', status_reason: 'INVOICE_NOT_PAYABLE' },
    ]);
    // Only the winner was debited.
    const balances = [await balanceOf(http, a), await balanceOf(http, b)].map((x) => x.available);
    expect(balances.sort()).toEqual([100_000n - 9_099n, 100_000n].sort());
    await verifyLedger();
  });

  it('concurrent partial payments never go beyond what is due', async () => {
    const users = [await payer(), await payer(), await payer()];
    const school = await billerId(http, users[0]!, 'SIM_SCHOOL');
    const reference = ref('MATRICULE', 10000);
    const lookups = [];
    for (const user of users) {
      const l = await lookupBill(http, user, school, reference);
      lookups.push({ user, lookupId: l.beneficiary_lookup_id, invoiceId: l.invoice.invoice_id });
    }
    const results = await raceToPay(lookups, '4000');
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    // The third finds only 2 000 left: refused (amount beyond what is due), order FAILED.
    const refused = results.filter((r) => r.status !== 201);
    expect(refused.map((r) => r.status)).toEqual([400]);
    expect(refused[0]!.body.error.details).toMatchObject({ remaining_minor: '2000' });
    const invoice = await ctx.owner.query(
      'SELECT status, paid_minor FROM app.invoices WHERE id = $1',
      [lookups[0]!.invoiceId],
    );
    expect(invoice.rows[0]).toEqual({ status: 'PARTIALLY_PAID', paid_minor: '8000' });
    await verifyLedger();
  });

  it('one link opened on two phones is paid once', async () => {
    const owner = await linkBusiness(http, await signUpActive(http));
    const org = await createOrg(http, owner, 'Deux Téléphones SARL');
    const locationId = await createLocation(http, owner, org.organization_id);
    const sale = await createSale(http, owner, org.organization_id, locationId, '5000');
    const a = await payer();
    const b = await payer();
    const la = await lookupLink(http, a, sale.payment_link.token).expect(201);
    const lb = await lookupLink(http, b, sale.payment_link.token).expect(201);
    const results = await raceToPay(
      [
        { user: a, lookupId: la.body.beneficiary_lookup_id as string },
        { user: b, lookupId: lb.body.beneficiary_lookup_id as string },
      ],
      '5000',
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const credited = await ctx.owner.query<{ n: string }>(
      `SELECT coalesce(sum(principal_minor), 0)::text AS n FROM app.payment_orders
        WHERE invoice_id = $1 AND status = 'COMPLETED'`,
      [sale.invoice_id],
    );
    expect(credited.rows[0]!.n).toBe('5000');
    await verifyLedger();
  });
});

describe('the database guards invoices', () => {
  it('refuses an overpayment, a direct change of the paid amount and a mismatched payment', async () => {
    const user = await payer();
    const water = await billerId(http, user, 'SIM_WATER');
    const l = await lookupBill(http, user, water, ref('EAU', 3000));
    const paid = await payLookup(http, user, l.beneficiary_lookup_id, '3000');
    expect(paid.res.status).toBe(201);

    const app = await ctx.owner.connect();
    try {
      await app.query('SET ROLE aurelius_app');
      await expect(
        app.query('UPDATE app.invoices SET paid_minor = 0, status = $2 WHERE id = $1', [
          l.invoice.invoice_id,
          'OPEN',
        ]),
      ).rejects.toThrow(/INVOICE_IMMUTABLE|INVALID_STATUS_TRANSITION/);
      await expect(
        app.query('UPDATE app.invoices SET amount_minor = 99999 WHERE id = $1', [
          l.invoice.invoice_id,
        ]),
      ).rejects.toThrow(/INVOICE_IMMUTABLE/);
      // The same completed order recorded twice, or recorded on another invoice: refused.
      await expect(
        app.query(
          `INSERT INTO app.invoice_payments (invoice_id, order_id, amount_minor, biller_status)
           VALUES ($1, $2, 3000, 'PENDING')`,
          [l.invoice.invoice_id, paid.orderId],
        ),
      ).rejects.toThrow(/invoice_payments_order_id_key/);
      const other = await lookupBill(http, user, water, ref('EAU', 3000));
      await expect(
        app.query(
          `INSERT INTO app.invoice_payments (invoice_id, order_id, amount_minor, biller_status)
           VALUES ($1, gen_random_uuid(), 3000, 'PENDING')`,
          [other.invoice.invoice_id],
        ),
      ).rejects.toThrow(/invoice_payments_order_id_fkey|INVOICE_PAYMENT_MISMATCH/);
      await expect(app.query('DELETE FROM app.invoice_payments')).rejects.toThrow(
        /permission denied/,
      );
      await expect(app.query("INSERT INTO app.billers (code) VALUES ('X')")).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await app.query('RESET ROLE');
      app.release();
    }
    // Even the schema owner cannot push an invoice beyond its amount.
    await expect(
      ctx.owner.query('UPDATE app.invoices SET paid_minor = amount_minor + 1 WHERE id = $1', [
        l.invoice.invoice_id,
      ]),
    ).rejects.toThrow(/INVOICE_IMMUTABLE|invoices_check/);
  });
});

describe('money settled versus biller confirmation (TC-D04)', () => {
  it('a silent biller leaves the bill pending, the payment completed, and nothing is paid again', async () => {
    const user = await payer();
    const elec = await billerId(http, user, 'SIM_ELECTRICITY');
    const silentBill = await lookupBill(http, user, elec, ref('NOCONFIRM', 4000));
    const normalBill = await lookupBill(http, user, elec, ref('CPT', 4000));
    const s = await payLookup(http, user, silentBill.beneficiary_lookup_id, '4000');
    const n = await payLookup(http, user, normalBill.beneficiary_lookup_id, '4000');
    expect([s.res.status, n.res.status]).toEqual([201, 201]);

    const pool = new pg.Pool({
      connectionString: inject('databaseUrl'),
      options: '-c role=aurelius_app',
      max: 3,
    });
    try {
      const handler = new BillerConfirmationHandler(
        pool,
        new SimulatedBillerConfirmationConnector('test'),
        new SimulatedNotificationConnector('test', silent),
        silent,
      );
      const pending = async () =>
        (
          await ctx.owner.query(
            `SELECT count(*)::int AS n FROM app.outbox_events
              WHERE topic = 'invoice.payment_recorded' AND processed_at IS NULL
                AND payload->>'invoice_id' = ANY ($1)`,
            [[silentBill.invoice.invoice_id, normalBill.invoice.invoice_id]],
          )
        ).rows[0].n as number;
      for (let i = 0; i < 20 && (await pending()) > 0; i++) {
        await processOutboxBatch(pool, handler, silent);
      }
      expect(await pending()).toBe(0);

      // Before the deadline nothing opens; past it, finance gets one item for the silent bill only,
      // and running the sweep again (or after the item is resolved) never opens a second one.
      const items = async () =>
        (
          await ctx.owner.query<{ kind: string; difference: string; ref: string; n: number }>(
            `SELECT kind, difference_minor::text AS difference, details->>'invoice_reference' AS ref,
                    count(*) OVER ()::int AS n
               FROM app.reconciliation_items
              WHERE details->>'order_id' = ANY ($1)`,
            [[s.orderId, n.orderId]],
          )
        ).rows;
      await openUnconfirmedBillItems(pool, '1 hour');
      expect(await items()).toEqual([]);
      expect(await openUnconfirmedBillItems(pool, '0 seconds')).toBeGreaterThan(0);
      await openUnconfirmedBillItems(pool, '0 seconds');
      expect(await items()).toEqual([
        {
          kind: 'BILLER_UNCONFIRMED',
          difference: '4000',
          ref: silentBill.invoice.reference,
          n: 1,
        },
      ]);
      // The application role cannot open such an item itself.
      await expect(
        pool.query(
          `INSERT INTO app.reconciliation_items (reference, source, kind, fingerprint, currency,
             difference_minor, description, due_at)
           VALUES ('RC-ZZZZZZZZZZ', 'BILLER_WATCH', 'BILLER_UNCONFIRMED', 'biller:forged', 'XAF', 1,
                   'forged', now())`,
        ),
      ).rejects.toThrow(/APPROVAL_REQUIRED/);
    } finally {
      await pool.end();
    }

    const states = await ctx.owner.query<{
      reference: string;
      biller_status: string;
      checked: boolean;
    }>(
      `SELECT i.reference, ip.biller_status, ip.biller_checked_at IS NOT NULL AS checked
         FROM app.invoice_payments ip JOIN app.invoices i ON i.id = ip.invoice_id
        WHERE i.id = ANY ($1) ORDER BY i.reference`,
      [[silentBill.invoice.invoice_id, normalBill.invoice.invoice_id]],
    );
    expect(states.rows).toEqual([
      { reference: normalBill.invoice.reference, biller_status: 'CONFIRMED', checked: true },
      { reference: silentBill.invoice.reference, biller_status: 'PENDING', checked: true },
    ]);
    const orders = await ctx.owner.query(
      'SELECT status FROM app.payment_orders WHERE id = ANY ($1)',
      [[s.orderId, n.orderId]],
    );
    expect(orders.rows.map((r) => r.status)).toEqual(['COMPLETED', 'COMPLETED']);
    // Each payment was posted once; the confirmation step posts nothing.
    const posted = await ctx.owner.query(
      `SELECT count(*)::int AS n FROM ledger.journal_transactions WHERE reference = ANY ($1)`,
      [[`payment:${s.orderId}`, `payment:${n.orderId}`]],
    );
    expect(posted.rows[0].n).toBe(2);
    await verifyLedger();
  });
});

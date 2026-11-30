import type pg from 'pg';
import type { Log } from './log.js';
import type { NotificationConnector, OutboxEvent } from './notification.connector.js';

export type BillerAnswer = { confirmed: true; billerReference: string } | { confirmed: false };

/** Tells a biller that a bill was paid and reads its confirmation (spec ch. 9). */
export interface BillerConfirmationConnector {
  readonly simulation: boolean;
  confirm(input: {
    billerCode: string;
    reference: string;
    invoicePaymentId: string;
    amountMinor: string;
  }): Promise<BillerAnswer>;
}

/**
 * SIMULATION: no real biller is connected (lot L06). Confirms every payment, except for
 * references starting with NOCONFIRM, where the biller stays silent (TC-D04). Refuses production.
 */
export class SimulatedBillerConfirmationConnector implements BillerConfirmationConnector {
  readonly simulation = true;

  constructor(appEnv: string) {
    if (appEnv === 'production') {
      throw new Error('SimulatedBillerConfirmationConnector must not run in production');
    }
  }

  confirm(input: { reference: string; invoicePaymentId: string }): Promise<BillerAnswer> {
    if (input.reference.startsWith('NOCONFIRM')) return Promise.resolve({ confirmed: false });
    return Promise.resolve({
      confirmed: true,
      billerReference: `SIM-${input.invoicePaymentId.slice(0, 8).toUpperCase()}`,
    });
  }
}

/**
 * Outbox handler for invoice.payment_recorded; every other topic goes to the next handler. The
 * money is already settled: whatever the biller answers, the payment is never replayed. A silent
 * biller leaves the payment PENDING for reconciliation (Phase 8), never "failed" (TC-D04).
 */
export class BillerConfirmationHandler implements NotificationConnector {
  readonly simulation: boolean;

  constructor(
    private readonly pool: pg.Pool,
    private readonly biller: BillerConfirmationConnector,
    private readonly next: NotificationConnector,
    private readonly log: Log,
  ) {
    this.simulation = biller.simulation || next.simulation;
  }

  async send(event: OutboxEvent): Promise<void> {
    if (event.topic !== 'invoice.payment_recorded') return this.next.send(event);
    const id = event.payload['invoice_payment_id'];
    if (typeof id !== 'string') return;
    const { rows } = await this.pool.query<{
      biller_status: string;
      amount_minor: string;
      reference: string;
      code: string;
    }>(
      `SELECT ip.biller_status, ip.amount_minor::text, i.reference, b.code
         FROM app.invoice_payments ip
         JOIN app.invoices i ON i.id = ip.invoice_id
         JOIN app.billers b ON b.id = i.biller_id
        WHERE ip.id = $1`,
      [id],
    );
    const p = rows[0];
    if (!p || p.biller_status !== 'PENDING') return;
    const answer = await this.biller.confirm({
      billerCode: p.code,
      reference: p.reference,
      invoicePaymentId: id,
      amountMinor: p.amount_minor,
    });
    if (answer.confirmed) {
      await this.pool.query(
        `UPDATE app.invoice_payments
            SET biller_status = 'CONFIRMED', biller_reference = $2, confirmed_at = now(), biller_checked_at = now()
          WHERE id = $1 AND biller_status = 'PENDING'`,
        [id, answer.billerReference],
      );
      this.log.info('SIMULATION biller confirmed a payment', { invoice_payment_id: id });
    } else {
      await this.pool.query(
        `UPDATE app.invoice_payments SET biller_checked_at = now()
          WHERE id = $1 AND biller_status = 'PENDING'`,
        [id],
      );
      this.log.warn('biller did not confirm; left pending for reconciliation', {
        invoice_payment_id: id,
      });
    }
  }
}

/**
 * PLACEHOLDER (ADR-0017; set by each biller contract, lot L06): a biller has 24 hours to confirm a paid bill; then finance gets a
 * reconciliation item, due within 2 days like the daily check's.
 */
export const BILLER_CONFIRMATION = {
  deadline: '24 hours',
  dueInterval: '2 days',
} as const;

/**
 * Opens a reconciliation item for each paid bill its biller has not confirmed past the deadline
 * (TC-D04). One item per payment, ever; the payment itself is never replayed. Safe every minute.
 */
export async function openUnconfirmedBillItems(
  pool: pg.Pool,
  deadline: string = BILLER_CONFIRMATION.deadline,
): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    'SELECT app.open_unconfirmed_bill_items($1::interval, $2::interval) AS n',
    [deadline, BILLER_CONFIRMATION.dueInterval],
  );
  return rows[0]?.n ?? 0;
}

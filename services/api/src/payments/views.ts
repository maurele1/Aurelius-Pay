import type { Queryable } from '../common/audit.service.js';

/** Tax line as stored in app.payment_quotes.taxes (amounts as strings, never numbers). */
export interface StoredTax {
  tax_rule_id: string;
  tax_code: string;
  version: number;
  collector: string;
  base: 'PRINCIPAL' | 'FEE';
  amount_minor: string;
}

export type OperationType =
  'INTERNAL_TRANSFER' | 'MERCHANT_PAYMENT' | 'BILL_PAYMENT' | 'GROUP_CONTRIBUTION';

export interface QuoteRow {
  id: string;
  user_id: string;
  operation_type: OperationType;
  payer_account_id: string;
  payee_account_id: string;
  beneficiary_lookup_id: string;
  currency: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  total_debit_minor: string;
  recipient_credit_minor: string;
  fee_rule_id: string;
  taxes: StoredTax[];
  placeholder_pricing: boolean;
  quote_hash: string;
  expires_at: Date;
  created_at: Date;
  invoice_id: string | null;
  merchant_location_id: string | null;
  contribution_id: string | null;
  payment_request_id: string | null;
  proximity_session_id: string | null;
}

export type OrderStatus =
  | 'AWAITING_AUTHORIZATION'
  | 'AWAITING_REVIEW'
  | 'AUTHORIZED'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'EXPIRED';

export interface OrderRow {
  id: string;
  user_id: string;
  quote_id: string;
  operation_type: OperationType;
  payer_account_id: string;
  payee_account_id: string;
  currency: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  total_debit_minor: string;
  invoice_id: string | null;
  merchant_location_id: string | null;
  contribution_id: string | null;
  payment_request_id: string | null;
  proximity_session_id: string | null;
  status: OrderStatus;
  status_reason: string | null;
  risk_outcome: string | null;
  hold_id: string | null;
  journal_transaction_id: string | null;
  authorized_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface OrderViewRow extends OrderRow {
  taxes: StoredTax[];
  quote_hash: string;
  quote_expires_at: Date;
  placeholder_pricing: boolean;
  recipient_credit_minor: string;
  payee_display_name: string;
  payee_masked_number: string;
}

const VIEW_SELECT = `
  SELECT o.*, q.taxes, q.quote_hash, q.expires_at AS quote_expires_at, q.placeholder_pricing,
         q.recipient_credit_minor, l.display_name AS payee_display_name,
         l.masked_number AS payee_masked_number
    FROM app.payment_orders o
    JOIN app.payment_quotes q ON q.id = o.quote_id
    JOIN app.beneficiary_lookups l ON l.id = q.beneficiary_lookup_id`;

export function taxesView(taxes: readonly StoredTax[]) {
  return taxes.map((t) => ({
    tax_code: t.tax_code,
    rule_version: t.version,
    base: t.base,
    amount_minor: t.amount_minor,
  }));
}

export function orderView(r: OrderViewRow) {
  return {
    order_id: r.id,
    status: r.status,
    status_reason: r.status_reason,
    operation_type: r.operation_type,
    currency: r.currency,
    payer_account_id: r.payer_account_id,
    recipient: {
      display_name: r.payee_display_name,
      account_number_masked: r.payee_masked_number,
    },
    principal_minor: r.principal_minor,
    fee_minor: r.fee_minor,
    taxes: taxesView(r.taxes),
    tax_total_minor: r.tax_total_minor,
    total_debit_minor: r.total_debit_minor,
    recipient_credit_minor: r.recipient_credit_minor,
    invoice_id: r.invoice_id,
    merchant_location_id: r.merchant_location_id,
    quote_id: r.quote_id,
    quote_hash: r.quote_hash,
    quote_expires_at: r.quote_expires_at.toISOString(),
    created_at: r.created_at.toISOString(),
    authorized_at: r.authorized_at?.toISOString() ?? null,
    completed_at: r.completed_at?.toISOString() ?? null,
    /** True while fees and taxes come from fictional placeholder rules. */
    simulation: r.placeholder_pricing,
  };
}

export type OrderView = ReturnType<typeof orderView>;

export async function loadOrderView(
  db: Queryable,
  orderId: string,
  userId: string,
): Promise<OrderView | undefined> {
  const { rows } = await db.query<OrderViewRow>(
    `${VIEW_SELECT} WHERE o.id = $1 AND o.user_id = $2`,
    [orderId, userId],
  );
  return rows[0] ? orderView(rows[0]) : undefined;
}

export async function listOrderViews(
  db: Queryable,
  userId: string,
  after: { createdUs: string; id: string } | undefined,
  limit: number,
): Promise<Array<{ view: OrderView; cursor: string }>> {
  const { rows } = await db.query<OrderViewRow & { created_us: string }>(
    `${VIEW_SELECT.replace('SELECT o.*', 'SELECT (extract(epoch FROM o.created_at) * 1000000)::bigint AS created_us, o.*')}
      WHERE o.user_id = $1
        AND ($2::bigint IS NULL
             OR (o.created_at, o.id) < (timestamptz 'epoch' + $2::bigint * interval '1 microsecond', $3::uuid))
      ORDER BY o.created_at DESC, o.id DESC
      LIMIT $4`,
    [userId, after?.createdUs ?? null, after?.id ?? null, limit],
  );
  return rows.map((r) => ({
    view: orderView(r),
    cursor: Buffer.from(JSON.stringify({ c: r.created_us, i: r.id })).toString('base64url'),
  }));
}

/** Receipt (spec ch. 7 "Historique et reçus"): only a COMPLETED order gives a final receipt. */
export function receiptView(view: OrderView, payerAccountNumberMasked: string) {
  const final = view.status === 'COMPLETED';
  return {
    receipt_type: final ? 'FINAL' : 'NOT_FINAL',
    // i18n key for the apps; a non-final receipt must never look like a proof of payment.
    notice_key: final ? 'receipt.final' : 'receipt.not_final_not_a_proof_of_payment',
    reference: view.order_id,
    status: view.status,
    date: view.completed_at ?? view.created_at,
    payer: { account_number_masked: payerAccountNumberMasked },
    recipient: view.recipient,
    currency: view.currency,
    principal_minor: view.principal_minor,
    fee_minor: view.fee_minor,
    taxes: view.taxes,
    tax_total_minor: view.tax_total_minor,
    total_debit_minor: view.total_debit_minor,
    recipient_credit_minor: view.recipient_credit_minor,
    operation_type: view.operation_type,
    invoice_id: view.invoice_id,
    channel: 'APP',
    support_reference: view.order_id,
    simulation: view.simulation,
  };
}

export async function payerNumberOf(db: Queryable, orderId: string): Promise<string> {
  const { rows } = await db.query<{ account_number: string }>(
    `SELECT pa.account_number FROM app.payment_orders o
       JOIN app.payment_accounts pa ON pa.id = o.payer_account_id WHERE o.id = $1`,
    [orderId],
  );
  return rows[0]!.account_number;
}

/** Records a status change and its event in the caller's transaction (spec ch. 14). */
export async function transition(
  db: Queryable,
  order: { id: string; status: OrderStatus },
  to: OrderStatus,
  event: string,
  opts: {
    actorUserId: string | null;
    correlationId: string | null;
    reason?: string | null;
    reference?: string | null;
    set?: Record<string, unknown>;
  },
): Promise<void> {
  const extra = Object.entries(opts.set ?? {});
  const assignments = extra.map(([col], i) => `${col} = $${i + 4}`);
  await db.query(
    `UPDATE app.payment_orders
        SET status = $2, status_reason = $3, updated_at = now()${assignments.length ? ', ' + assignments.join(', ') : ''}
      WHERE id = $1`,
    [order.id, to, opts.reason ?? null, ...extra.map(([, v]) => v)],
  );
  await db.query(
    `INSERT INTO app.payment_order_events (order_id, from_status, to_status, event, actor_user_id, correlation_id, reference)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      order.id,
      order.status,
      to,
      event,
      opts.actorUserId,
      opts.correlationId,
      opts.reference ?? null,
    ],
  );
  order.status = to;
}

export async function enqueueOutbox(
  db: Queryable,
  event: {
    topic: string;
    aggregateType: string;
    aggregateId: string;
    dedupeKey: string;
    payload: Record<string, string>;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO app.outbox_events (topic, aggregate_type, aggregate_id, dedupe_key, payload)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (topic, dedupe_key) DO NOTHING`,
    [
      event.topic,
      event.aggregateType,
      event.aggregateId,
      event.dedupeKey,
      JSON.stringify(event.payload),
    ],
  );
}

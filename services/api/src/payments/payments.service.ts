import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction, isUniqueViolation } from '../common/db.js';
import { FeatureFlagsService } from '../common/feature-flags.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { type InvoiceRow, payable, remainingOf } from '../invoices/invoice.js';
import { PG_POOL } from '../tokens.js';
import { maskAccountNumber } from './beneficiaries.service.js';
import { limitsFor, PAYMENTS_POLICY } from './payments.policy.js';
import { price } from './pricing.js';
import { PricingService } from './pricing.service.js';
import { quoteHash } from './quote-hash.js';
import {
  listOrderViews,
  loadOrderView,
  type OperationType,
  type OrderRow,
  type OrderView,
  payerNumberOf,
  type QuoteRow,
  receiptView,
  taxesView,
  transition,
} from './views.js';

export interface PayerAccountRow {
  id: string;
  user_id: string;
  status: string;
  country: string;
  currency: string;
  legal_entity: string;
  ledger_account_id: string | null;
}

/**
 * Quotes and payment orders (spec ch. 7, 14). The server computes every amount; the client only
 * names accounts, a beneficiary lookup and the principal.
 */
@Injectable()
export class PaymentsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly pricing: PricingService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly flags: FeatureFlagsService,
  ) {}

  async createQuote(
    userId: string,
    input: {
      payerAccountId: string;
      beneficiaryLookupId: string;
      amountMinor: bigint;
      currency: string;
    },
  ) {
    return inTransaction(this.pool, async (db) => {
      const payer = await this.ownedAccount(db, userId, input.payerAccountId);
      if (payer.status !== 'ACTIVE' || !payer.ledger_account_id) {
        throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot send payments');
      }
      if (payer.currency !== input.currency) {
        throw new ApiError('VALIDATION_FAILED', 'Currency does not match the account', {
          fields: ['currency'],
        });
      }

      const lookup = await db.query<{
        payee_account_id: string;
        display_name: string;
        masked_number: string;
        source:
          | 'ACCOUNT_NUMBER'
          | 'MERCHANT_ACCOUNT'
          | 'MERCHANT_LOCATION'
          | 'INVOICE'
          | 'PAYMENT_REQUEST'
          | 'PROXIMITY';
        invoice_id: string | null;
        merchant_location_id: string | null;
        payment_request_id: string | null;
        proximity_session_id: string | null;
      }>(
        `SELECT payee_account_id, display_name, masked_number, source, invoice_id, merchant_location_id,
                payment_request_id, proximity_session_id
           FROM app.beneficiary_lookups
          WHERE id = $1 AND requester_user_id = $2 AND expires_at > now() AND payee_account_id IS NOT NULL`,
        [input.beneficiaryLookupId, userId],
      );
      const target = lookup.rows[0];
      if (!target) throw beneficiaryUnavailable();
      const payee = await db.query<{ status: string; currency: string }>(
        'SELECT status, currency FROM app.payment_accounts WHERE id = $1',
        [target.payee_account_id],
      );
      if (
        target.payee_account_id === payer.id ||
        payee.rows[0]?.status !== 'ACTIVE' ||
        payee.rows[0].currency !== payer.currency
      ) {
        throw beneficiaryUnavailable();
      }
      let operationType: OperationType = 'INTERNAL_TRANSFER';
      if (target.source === 'MERCHANT_LOCATION') {
        operationType = 'MERCHANT_PAYMENT';
        const loc = await db.query(
          `SELECT 1 FROM app.merchant_locations
            WHERE id = $1 AND status = 'ACTIVE' AND 'SALES' = ANY (services)`,
          [target.merchant_location_id],
        );
        if (!loc.rowCount) throw beneficiaryUnavailable();
      } else if (target.source === 'MERCHANT_ACCOUNT') {
        // A business paid by its AP code (ADR-0018): still an active business, card still open.
        operationType = 'MERCHANT_PAYMENT';
        const org = await db.query(
          `SELECT 1 FROM app.payment_accounts pa
             JOIN app.organizations o ON o.id = pa.organization_id AND o.status = 'ACTIVE'
            WHERE pa.id = $1`,
          [target.payee_account_id],
        );
        if (!org.rowCount || !(await this.flags.isEnabled('quick_pay_enabled', db))) {
          throw beneficiaryUnavailable();
        }
      } else if (target.source === 'PAYMENT_REQUEST') {
        // A request the payer opened (ADR-0019): still open, for them, at exactly this amount.
        const r = (
          await db.query<{
            status: string;
            expired: boolean;
            payer_account_id: string;
            amount_minor: string;
            currency: string;
            business: boolean;
          }>(
            `SELECT r.status, r.expires_at <= now() AS expired, r.payer_account_id,
                    r.amount_minor, r.currency, pa.organization_id IS NOT NULL AS business
               FROM app.payment_requests r
               JOIN app.payment_accounts pa ON pa.id = r.payee_account_id
              WHERE r.id = $1`,
            [target.payment_request_id],
          )
        ).rows[0]!;
        if (r.status !== 'OPEN' || r.expired) {
          throw new ApiError('CONFLICT', 'This payment request cannot be paid', {
            reason: 'REQUEST_NOT_PAYABLE',
          });
        }
        if (r.payer_account_id !== payer.id || r.currency !== payer.currency) {
          throw beneficiaryUnavailable();
        }
        if (BigInt(r.amount_minor) !== input.amountMinor) {
          throw new ApiError('VALIDATION_FAILED', 'The amount is the one requested', {
            fields: ['amount_minor'],
            amount_minor: r.amount_minor,
          });
        }
        operationType = r.business ? 'MERCHANT_PAYMENT' : 'INTERNAL_TRANSFER';
      } else if (target.source === 'PROXIMITY') {
        // A proximity session where the caller pays (ADR-0020): direction set, still in its
        // window, this payer, and the amount the receiver asked if any.
        const s = (
          await db.query<{
            status: string;
            expired: boolean;
            payer_account_id: string | null;
            amount_minor: string | null;
            currency: string;
            business: boolean;
          }>(
            `SELECT s.status, s.expires_at <= now() AS expired, s.payer_account_id,
                    s.amount_minor, s.currency, pa.organization_id IS NOT NULL AS business
               FROM app.proximity_sessions s
               JOIN app.payment_accounts pa ON pa.id = s.payee_account_id
              WHERE s.id = $1`,
            [target.proximity_session_id],
          )
        ).rows[0];
        if (!s || s.status !== 'READY' || s.expired) {
          throw new ApiError('CONFLICT', 'This session is no longer active', {
            reason: 'SESSION_NOT_ACTIVE',
          });
        }
        if (s.payer_account_id !== payer.id || s.currency !== payer.currency) {
          throw beneficiaryUnavailable();
        }
        if (s.amount_minor !== null && BigInt(s.amount_minor) !== input.amountMinor) {
          throw new ApiError('VALIDATION_FAILED', 'The amount is the one asked', {
            fields: ['amount_minor'],
            amount_minor: s.amount_minor,
          });
        }
        operationType = s.business ? 'MERCHANT_PAYMENT' : 'INTERNAL_TRANSFER';
      } else if (target.source === 'INVOICE') {
        const invoice = (
          await db.query<InvoiceRow>('SELECT * FROM app.invoices WHERE id = $1', [
            target.invoice_id,
          ])
        ).rows[0]!;
        operationType = invoice.kind === 'BILL' ? 'BILL_PAYMENT' : 'MERCHANT_PAYMENT';
        checkInvoiceAmount(invoice, input.amountMinor, payer.currency);
      }

      return this.storeQuote(db, userId, payer, {
        operationType,
        payeeAccountId: target.payee_account_id,
        beneficiaryLookupId: input.beneficiaryLookupId,
        displayName: target.display_name,
        maskedNumber: target.masked_number,
        invoiceId: target.invoice_id,
        merchantLocationId: target.merchant_location_id,
        contributionId: null,
        paymentRequestId: target.payment_request_id,
        proximitySessionId: target.proximity_session_id,
        amountMinor: input.amountMinor,
      });
    });
  }

  /**
   * A quote for a tontine contribution (ADR-0012): the payee is the round's beneficiary, the
   * amount is the group's, both set by the server. The caller has checked that the contribution
   * is the payer's own and due; authorization checks it again under lock.
   */
  async quoteContribution(
    db: Queryable,
    userId: string,
    payerAccountId: string,
    target: {
      payeeAccountId: string;
      displayName: string;
      maskedNumber: string;
      contributionId: string;
      amountMinor: bigint;
      currency: string;
    },
  ) {
    const payer = await this.ownedAccount(db, userId, payerAccountId);
    if (payer.status !== 'ACTIVE' || !payer.ledger_account_id) {
      throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot send payments');
    }
    if (payer.currency !== target.currency) {
      throw new ApiError('VALIDATION_FAILED', 'Currency does not match the account', {
        fields: ['currency'],
      });
    }
    const lookup = await db.query<{ id: string }>(
      `INSERT INTO app.beneficiary_lookups (requester_user_id, payee_account_id, display_name,
         masked_number, expires_at, source)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), 'GROUP_CONTRIBUTION') RETURNING id`,
      [
        userId,
        target.payeeAccountId,
        target.displayName,
        target.maskedNumber,
        PAYMENTS_POLICY.beneficiaryLookupTtlSeconds,
      ],
    );
    return this.storeQuote(db, userId, payer, {
      operationType: 'GROUP_CONTRIBUTION',
      payeeAccountId: target.payeeAccountId,
      beneficiaryLookupId: lookup.rows[0]!.id,
      displayName: target.displayName,
      maskedNumber: target.maskedNumber,
      invoiceId: null,
      merchantLocationId: null,
      contributionId: target.contributionId,
      paymentRequestId: null,
      proximitySessionId: null,
      amountMinor: target.amountMinor,
    });
  }

  /** Prices a quote, checks limits and stores it; every amount is computed here (ch. 13). */
  private async storeQuote(
    db: Queryable,
    userId: string,
    payer: PayerAccountRow,
    target: {
      operationType: OperationType;
      payeeAccountId: string;
      beneficiaryLookupId: string;
      displayName: string;
      maskedNumber: string;
      invoiceId: string | null;
      merchantLocationId: string | null;
      contributionId: string | null;
      paymentRequestId: string | null;
      proximitySessionId: string | null;
      amountMinor: bigint;
    },
  ) {
    const operationType = target.operationType;
    const input = {
      amountMinor: target.amountMinor,
      beneficiaryLookupId: target.beneficiaryLookupId,
    };
    const limits = limitsFor(payer.country, payer.currency);
    if (!limits) {
      throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
        component: 'LIMITS',
      });
    }
    const rules = await this.pricing.resolve(
      {
        operationType,
        country: payer.country,
        currency: payer.currency,
        principalMinor: input.amountMinor,
      },
      db,
    );
    const b = price(input.amountMinor, rules.fee, rules.taxes);
    // Same comparison as at authorization: the whole debit (principal + fee + taxes).
    if (b.totalDebitMinor > limits.perOperationMinor) {
      throw new ApiError('LIMIT_EXCEEDED', 'This payment exceeds a limit of your account', {
        limit: 'PER_OPERATION',
        max_minor: limits.perOperationMinor.toString(),
      });
    }
    const balance = await this.ledger.getBalance(payer.ledger_account_id!, db);

    const id = randomUUID();
    const expiresAt = new Date(Date.now() + PAYMENTS_POLICY.quoteTtlSeconds * 1000);
    const placeholder = rules.fee.placeholder || rules.taxes.some((t) => t.placeholder);
    const invoiceId = target.invoiceId;
    const merchantLocationId = target.merchantLocationId;
    const contributionId = target.contributionId;
    const paymentRequestId = target.paymentRequestId;
    const proximitySessionId = target.proximitySessionId;
    const hash = quoteHash({
      quoteId: id,
      operationType,
      payerAccountId: payer.id,
      payeeAccountId: target.payeeAccountId,
      currency: payer.currency,
      principalMinor: b.principalMinor,
      feeMinor: b.feeMinor,
      feeRuleId: rules.fee.id,
      taxes: b.taxes,
      totalDebitMinor: b.totalDebitMinor,
      recipientCreditMinor: b.recipientCreditMinor,
      expiresAt,
      invoiceId,
      merchantLocationId,
      contributionId,
      paymentRequestId,
      proximitySessionId,
    });
    const storedTaxes = b.taxes.map((t) => ({
      tax_rule_id: t.taxRuleId,
      tax_code: t.taxCode,
      version: t.version,
      collector: t.collector,
      base: t.base,
      amount_minor: t.amountMinor.toString(),
    }));
    await db.query(
      `INSERT INTO app.payment_quotes (id, user_id, operation_type, payer_account_id, payee_account_id,
         beneficiary_lookup_id, currency, principal_minor, fee_minor, tax_total_minor, total_debit_minor,
         recipient_credit_minor, fee_rule_id, taxes, placeholder_pricing, quote_hash, expires_at,
         invoice_id, merchant_location_id, contribution_id, payment_request_id, proximity_session_id)
       VALUES ($1, $2, $17, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $18, $19,
         $20, $21, $22)`,
      [
        id,
        userId,
        payer.id,
        target.payeeAccountId,
        input.beneficiaryLookupId,
        payer.currency,
        b.principalMinor.toString(),
        b.feeMinor.toString(),
        b.taxTotalMinor.toString(),
        b.totalDebitMinor.toString(),
        b.recipientCreditMinor.toString(),
        rules.fee.id,
        JSON.stringify(storedTaxes),
        placeholder,
        hash,
        expiresAt,
        operationType,
        invoiceId,
        merchantLocationId,
        contributionId,
        paymentRequestId,
        proximitySessionId,
      ],
    );
    return {
      quote_id: id,
      operation_type: operationType,
      invoice_id: invoiceId,
      merchant_location_id: merchantLocationId,
      ...(contributionId ? { contribution_id: contributionId } : {}),
      ...(paymentRequestId ? { payment_request_id: paymentRequestId } : {}),
      ...(proximitySessionId ? { proximity_session_id: proximitySessionId } : {}),
      currency: payer.currency,
      payer_account_id: payer.id,
      recipient: {
        display_name: target.displayName,
        account_number_masked: target.maskedNumber,
      },
      principal_minor: b.principalMinor.toString(),
      fee_minor: b.feeMinor.toString(),
      fee_rule_version: `${rules.fee.ruleCode}@${rules.fee.version}`,
      taxes: taxesView(storedTaxes),
      tax_total_minor: b.taxTotalMinor.toString(),
      total_debit_minor: b.totalDebitMinor.toString(),
      recipient_credit_minor: b.recipientCreditMinor.toString(),
      estimated_available_after_minor: (balance.availableMinor - b.totalDebitMinor).toString(),
      quote_hash: hash,
      expires_at: expiresAt.toISOString(),
      simulation: placeholder,
    };
  }

  async createOrder(
    userId: string,
    quoteId: string,
    correlationId: string | null,
  ): Promise<OrderView> {
    return inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<QuoteRow & { expired: boolean }>(
        'SELECT *, expires_at <= now() AS expired FROM app.payment_quotes WHERE id = $1 AND user_id = $2',
        [quoteId, userId],
      );
      const q = rows[0];
      if (!q) throw new ApiError('NOT_FOUND', 'Not found');
      if (q.expired)
        throw new ApiError('QUOTE_EXPIRED', 'This quote has expired; request a new one');

      const orderId = randomUUID();
      await db.query('SAVEPOINT create_order');
      try {
        await db.query(
          `INSERT INTO app.payment_orders (id, user_id, quote_id, operation_type, payer_account_id, payee_account_id,
             currency, principal_minor, fee_minor, tax_total_minor, total_debit_minor, status,
             invoice_id, merchant_location_id, contribution_id, payment_request_id,
             proximity_session_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'AWAITING_AUTHORIZATION', $12, $13,
             $14, $15, $16)`,
          [
            orderId,
            userId,
            q.id,
            q.operation_type,
            q.payer_account_id,
            q.payee_account_id,
            q.currency,
            q.principal_minor,
            q.fee_minor,
            q.tax_total_minor,
            q.total_debit_minor,
            q.invoice_id,
            q.merchant_location_id,
            q.contribution_id,
            q.payment_request_id,
            q.proximity_session_id,
          ],
        );
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT create_order');
        if (isUniqueViolation(err, 'payment_orders_quote_id_key')) {
          throw new ApiError('CONFLICT', 'An order already exists for this quote');
        }
        // The proximity session closed or its window ended after the quote (ADR-0020).
        if ((err as { code?: string }).code === 'AP020') {
          throw new ApiError('CONFLICT', 'This session is no longer active', {
            reason: 'SESSION_NOT_ACTIVE',
          });
        }
        throw err;
      }
      await db.query(
        `INSERT INTO app.payment_order_events (order_id, from_status, to_status, event, actor_user_id, correlation_id)
         VALUES ($1, NULL, 'AWAITING_AUTHORIZATION', 'ORDER_CREATED', $2, $3)`,
        [orderId, userId, correlationId],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'PAYMENT_ORDER_CREATED',
          objectType: 'payment_order',
          objectId: orderId,
          correlationId,
        },
        db,
      );
      return (await loadOrderView(db, orderId, userId))!;
    });
  }

  async cancel(userId: string, orderId: string, correlationId: string | null): Promise<OrderView> {
    await this.expireStale(userId);
    return inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<OrderRow>(
        'SELECT * FROM app.payment_orders WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [orderId, userId],
      );
      const order = rows[0];
      if (!order) throw new ApiError('NOT_FOUND', 'Not found');
      if (order.status !== 'CANCELLED') {
        if (order.status === 'AWAITING_REVIEW' && order.hold_id) {
          await this.ledger.releaseHold(order.hold_id, db);
        } else if (order.status !== 'AWAITING_AUTHORIZATION' && order.status !== 'AUTHORIZED') {
          throw new ApiError('CONFLICT', 'This order can no longer be cancelled', {
            status: order.status,
          });
        }
        await transition(db, order, 'CANCELLED', 'CANCELLED_BY_PAYER', {
          actorUserId: userId,
          correlationId,
          reason: 'CANCELLED_BY_PAYER',
        });
        await this.audit.record(
          {
            actorUserId: userId,
            action: 'PAYMENT_ORDER_CANCELLED',
            objectType: 'payment_order',
            objectId: orderId,
            correlationId,
          },
          db,
        );
      }
      return (await loadOrderView(db, orderId, userId))!;
    });
  }

  async get(userId: string, orderId: string): Promise<OrderView> {
    await this.expireStale(userId);
    const view = await loadOrderView(this.pool, orderId, userId);
    if (!view) throw new ApiError('NOT_FOUND', 'Not found');
    return view;
  }

  async list(userId: string, cursor: string | undefined, limit: number) {
    await this.expireStale(userId);
    const after = cursor ? decodeCursor(cursor) : undefined;
    const rows = await listOrderViews(this.pool, userId, after, limit + 1);
    const page = rows.slice(0, limit);
    return {
      orders: page.map((r) => r.view),
      next_cursor: rows.length > limit ? page[page.length - 1]!.cursor : null,
    };
  }

  async receipt(userId: string, orderId: string) {
    const view = await this.get(userId, orderId);
    return receiptView(view, maskAccountNumber(await payerNumberOf(this.pool, orderId)));
  }

  /**
   * Orders whose quote expired before authorization become EXPIRED (spec ch. 14), and so do orders
   * whose review was not decided before the hold expired (the hold is released, ADR-0004).
   */
  private async expireStale(userId: string): Promise<void> {
    await this.pool.query('SELECT app.expire_review_orders($1)', [userId]);
    await this.pool.query(
      `WITH expired AS (
         UPDATE app.payment_orders o
            SET status = 'EXPIRED', status_reason = 'QUOTE_EXPIRED', updated_at = now()
           FROM app.payment_quotes q
          WHERE q.id = o.quote_id AND o.user_id = $1 AND o.status = 'AWAITING_AUTHORIZATION'
            AND q.expires_at <= now()
         RETURNING o.id)
       INSERT INTO app.payment_order_events (order_id, from_status, to_status, event)
       SELECT id, 'AWAITING_AUTHORIZATION', 'EXPIRED', 'QUOTE_EXPIRED' FROM expired`,
      [userId],
    );
  }

  private async ownedAccount(
    db: Queryable,
    userId: string,
    accountId: string,
  ): Promise<PayerAccountRow> {
    const { rows } = await db.query<PayerAccountRow>(
      `SELECT id, user_id, status, country, currency, legal_entity, ledger_account_id
         FROM app.payment_accounts WHERE id = $1 AND user_id = $2`,
      [accountId, userId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }
}

/**
 * The amount a payer may put on an invoice (spec ch. 8, 9): never more than what remains, and
 * exactly what remains unless the issuer allows partial payments. Checked again, under lock, at
 * authorization, and the database refuses any overpayment.
 */
export function checkInvoiceAmount(invoice: InvoiceRow, amountMinor: bigint, currency: string) {
  if (!payable(invoice)) {
    throw new ApiError('CONFLICT', 'This invoice cannot be paid', {
      reason: 'INVOICE_NOT_PAYABLE',
      status: invoice.status,
    });
  }
  if (invoice.currency !== currency) {
    throw new ApiError('VALIDATION_FAILED', 'Currency does not match the invoice', {
      fields: ['currency'],
    });
  }
  const remaining = remainingOf(invoice);
  if (amountMinor > remaining || (!invoice.allow_partial && amountMinor !== remaining)) {
    throw new ApiError('VALIDATION_FAILED', 'This amount does not match what is due', {
      fields: ['amount_minor'],
      remaining_minor: remaining.toString(),
      allow_partial: invoice.allow_partial,
    });
  }
}

function beneficiaryUnavailable(): ApiError {
  return new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive payments');
}

function decodeCursor(cursor: string): { createdUs: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      c?: unknown;
      i?: unknown;
    };
    if (
      typeof v.c === 'string' &&
      /^\d{1,19}$/.test(v.c) &&
      typeof v.i === 'string' &&
      /^[0-9a-f-]{36}$/.test(v.i)
    ) {
      return { createdUs: v.c, id: v.i };
    }
  } catch {
    // fall through
  }
  throw new ApiError('VALIDATION_FAILED', 'Invalid cursor', { fields: ['cursor'] });
}

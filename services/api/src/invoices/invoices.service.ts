import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction, isUniqueViolation } from '../common/db.js';
import type { AppConfig } from '../config.js';
import { type Membership, OrganizationsService } from '../organizations/organizations.service.js';
import { can } from '../organizations/roles.js';
import { displayName, maskAccountNumber } from '../payments/beneficiaries.service.js';
import { PAYMENTS_POLICY } from '../payments/payments.policy.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { type BillerCategory, BillerConnector } from './biller.connector.js';
import { type InvoiceRow, normalizeReference, payable, remainingOf } from './invoice.js';
import { INVOICES_POLICY } from './invoices.policy.js';
import { paymentLinkUri, signPaymentLink, verifyPaymentLink } from './payment-links.js';

/** The issuer as a payer sees it: verified name and masked account, nothing else. */
interface IssuerRow {
  org_status: string;
  trade_name: string | null;
  legal_name: string;
  account_id: string | null;
  account_status: string | null;
  account_number: string | null;
  biller_name: string | null;
  biller_simulation: boolean | null;
  location_name: string | null;
}

const ISSUER_SELECT = `
  SELECT o.status AS org_status, o.trade_name, o.legal_name, pa.id AS account_id,
         pa.status AS account_status, pa.account_number,
         b.display_name AS biller_name, b.simulation AS biller_simulation, l.name AS location_name
    FROM app.invoices i
    JOIN app.organizations o ON o.id = i.issuer_organization_id
    LEFT JOIN app.payment_accounts pa ON pa.organization_id = o.id
    LEFT JOIN app.billers b ON b.id = i.biller_id
    LEFT JOIN app.merchant_locations l ON l.id = i.location_id
   WHERE i.id = $1`;

/**
 * Invoices (spec ch. 9 "Moteur commun", ch. 8 "Encaissements"). One engine for billers' bills and
 * merchants' payment requests. A payer only ever sees the issuer, the reference, the label and the
 * amounts: private details stay with the issuer, and paying gives no right to read them (TC-D02).
 * Paying goes through the normal quote, PIN and passkey of the payment engine.
 */
@Injectable()
export class InvoicesService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly billers: BillerConnector,
    private readonly orgs: OrganizationsService,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------------------------------
  // Customer side
  // ------------------------------------------------------------------------------------------

  async listBillers() {
    const { rows } = await this.pool.query<{
      id: string;
      code: string;
      display_name: string;
      category: BillerCategory;
      simulation: boolean;
      confirms_payments: boolean;
    }>(
      `SELECT b.id, b.code, b.display_name, b.category, b.simulation, b.confirms_payments
         FROM app.billers b JOIN app.organizations o ON o.id = b.organization_id
        WHERE b.status = 'ACTIVE' AND o.status = 'ACTIVE'
        ORDER BY b.category, b.display_name, b.id`,
    );
    return {
      billers: rows.map((b) => ({
        biller_id: b.id,
        code: b.code,
        display_name: b.display_name,
        category: b.category,
        confirms_payments: b.confirms_payments,
        simulation: b.simulation,
      })),
    };
  }

  /** POST /invoice-lookups with a biller and a reference: the biller says what is due now. */
  async lookupByReference(userId: string, billerId: string, rawReference: string) {
    const reference = normalizeReference(rawReference);
    if (!reference) {
      throw new ApiError('VALIDATION_FAILED', 'Invalid reference', { fields: ['reference'] });
    }
    const out = await inTransaction(this.pool, async (db) => {
      // Count and record under one per-user lock, so concurrent lookups cannot exceed the cap.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('invoice-lookup:' || $1, 0))", [
        userId,
      ]);
      const recent = await db.query<{ n: string }>(
        `SELECT count(*) AS n FROM app.beneficiary_lookups
          WHERE requester_user_id = $1 AND source = 'INVOICE' AND created_at > now() - interval '1 hour'`,
        [userId],
      );
      if (Number(recent.rows[0]!.n) >= INVOICES_POLICY.invoiceLookupsPerHour) {
        throw new ApiError('RATE_LIMITED', 'Too many lookups; try again later');
      }
      const { rows } = await db.query<{
        id: string;
        code: string;
        category: BillerCategory;
        organization_id: string;
      }>(
        `SELECT b.id, b.code, b.category, b.organization_id FROM app.billers b
           JOIN app.organizations o ON o.id = b.organization_id
          WHERE b.id = $1 AND b.status = 'ACTIVE' AND o.status = 'ACTIVE'`,
        [billerId],
      );
      const biller = rows[0];
      if (!biller) throw new ApiError('NOT_FOUND', 'Not found');

      // SIMULATED connector, answered locally. A real one is a network call: it will move out of
      // this transaction with its own timeout and retry policy (lot L06).
      const bill = await this.billers.lookup(biller, reference);
      if (!bill) {
        await this.recordLookup(db, userId, null, null);
        return null;
      }
      await db.query(
        `INSERT INTO app.invoices (issuer_organization_id, kind, biller_id, reference, category,
           public_label, private_details, currency, amount_minor, allow_partial, due_date)
         VALUES ($1, 'BILL', $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (issuer_organization_id, reference) DO NOTHING`,
        [
          biller.organization_id,
          biller.id,
          reference,
          biller.category,
          bill.publicLabel,
          bill.privateDetails ? JSON.stringify(bill.privateDetails) : null,
          bill.currency,
          bill.amountMinor.toString(),
          bill.allowPartial,
          bill.dueDate,
        ],
      );
      const invoice = (
        await db.query<InvoiceRow>(
          'SELECT * FROM app.invoices WHERE issuer_organization_id = $1 AND reference = $2',
          [biller.organization_id, reference],
        )
      ).rows[0]!;
      return this.publicLookup(db, userId, invoice);
    });
    if (!out) throw new ApiError('NOT_FOUND', 'No invoice with this reference');
    return out;
  }

  /** POST /invoice-lookups with a payment link: opening it shows the request and debits nothing. */
  async lookupByLink(userId: string, token: string) {
    const linkId = verifyPaymentLink(this.config.paymentLinkKey, token);
    if (!linkId) throw new ApiError('NOT_FOUND', 'Not found');
    return inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<InvoiceRow & { link_live: boolean }>(
        `SELECT i.*, (pl.revoked_at IS NULL AND pl.expires_at > now()) AS link_live
           FROM app.payment_links pl JOIN app.invoices i ON i.id = pl.invoice_id
          WHERE pl.id = $1`,
        [linkId],
      );
      const invoice = rows[0];
      if (!invoice) throw new ApiError('NOT_FOUND', 'Not found');
      if (!invoice.link_live) {
        throw new ApiError('CONFLICT', 'This payment link has expired', {
          reason: 'LINK_EXPIRED',
        });
      }
      return this.publicLookup(db, userId, invoice);
    });
  }

  /** GET /invoices/{id}: only for a customer who looked it up or paid it; never private details. */
  async getForPayer(userId: string, invoiceId: string) {
    const { rows } = await this.pool.query<InvoiceRow>(
      `SELECT i.* FROM app.invoices i
        WHERE i.id = $1
          AND (EXISTS (SELECT 1 FROM app.beneficiary_lookups l
                        WHERE l.invoice_id = i.id AND l.requester_user_id = $2)
               OR EXISTS (SELECT 1 FROM app.payment_orders o WHERE o.invoice_id = i.id AND o.user_id = $2))`,
      [invoiceId, userId],
    );
    const invoice = rows[0];
    if (!invoice) throw new ApiError('NOT_FOUND', 'Not found');
    const issuer = await this.issuer(this.pool, invoice.id);
    const mine = await this.pool.query<{
      id: string;
      status: string;
      principal_minor: string;
      completed_at: Date | null;
      biller_status: string | null;
    }>(
      `SELECT o.id, o.status, o.principal_minor, o.completed_at, ip.biller_status
         FROM app.payment_orders o LEFT JOIN app.invoice_payments ip ON ip.order_id = o.id
        WHERE o.invoice_id = $1 AND o.user_id = $2 AND o.status <> 'AWAITING_AUTHORIZATION'
        ORDER BY o.created_at, o.id`,
      [invoice.id, userId],
    );
    return {
      ...publicInvoiceView(invoice, issuer),
      my_payments: mine.rows.map((o) => ({
        order_id: o.id,
        status: o.status,
        amount_minor: o.principal_minor,
        completed_at: o.completed_at?.toISOString() ?? null,
        biller_confirmation: billerConfirmation(o.biller_status),
      })),
    };
  }

  // ------------------------------------------------------------------------------------------
  // Business side
  // ------------------------------------------------------------------------------------------

  /** POST /invoices: a payment request of an exact amount at a location, with its signed link. */
  async createSale(
    userId: string,
    input: {
      organizationId: string;
      locationId: string;
      tillId?: string | undefined;
      amountMinor: bigint;
      currency: string;
      label: string;
      reference?: string | undefined;
      allowPartial: boolean;
      ttlSeconds: number;
    },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const m = await this.orgs.require(userId, input.organizationId, 'sales.create', db);
      this.orgs.requireActive(m);
      if (m.locationId && m.locationId !== input.locationId) {
        throw new ApiError('NOT_FOUND', 'Not found');
      }
      const loc = await db.query<{ status: string; services: string[] }>(
        `SELECT status, services FROM app.merchant_locations
          WHERE id = $1 AND organization_id = $2 FOR SHARE`,
        [input.locationId, input.organizationId],
      );
      if (!loc.rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
      if (loc.rows[0].status !== 'ACTIVE' || !loc.rows[0].services.includes('SALES')) {
        throw new ApiError('CONFLICT', 'This location does not take sales', {
          reason: 'LOCATION_NOT_SELLING',
        });
      }
      if (input.tillId) {
        const till = await db.query<{ status: string }>(
          'SELECT status FROM app.merchant_tills WHERE id = $1 AND location_id = $2',
          [input.tillId, input.locationId],
        );
        if (!till.rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
        if (till.rows[0].status !== 'ACTIVE') {
          throw new ApiError('CONFLICT', 'This till is closed', { reason: 'TILL_CLOSED' });
        }
      }
      const account = await db.query<{ currency: string; status: string }>(
        'SELECT currency, status FROM app.payment_accounts WHERE organization_id = $1',
        [input.organizationId],
      );
      if (account.rows[0]?.status !== 'ACTIVE') {
        throw new ApiError('ACCOUNT_RESTRICTED', 'The organization is not active');
      }
      if (account.rows[0].currency !== input.currency) {
        throw new ApiError('VALIDATION_FAILED', 'Currency does not match the account', {
          fields: ['currency'],
        });
      }
      const reference = input.reference
        ? normalizeReference(input.reference)
        : `S-${randomBytes(6).toString('hex').toUpperCase()}`;
      if (!reference) {
        throw new ApiError('VALIDATION_FAILED', 'Invalid reference', { fields: ['reference'] });
      }

      await db.query('SAVEPOINT create_sale');
      let invoice: InvoiceRow;
      try {
        invoice = (
          await db.query<InvoiceRow>(
            `INSERT INTO app.invoices (issuer_organization_id, kind, location_id, till_id, reference,
               category, public_label, currency, amount_minor, allow_partial, expires_at, created_by_user_id)
             VALUES ($1, 'SALE', $2, $3, $4, 'SALE', $5, $6, $7, $8, now() + make_interval(secs => $9), $10)
             RETURNING *`,
            [
              input.organizationId,
              input.locationId,
              input.tillId ?? null,
              reference,
              input.label,
              input.currency,
              input.amountMinor.toString(),
              input.allowPartial,
              input.ttlSeconds,
              userId,
            ],
          )
        ).rows[0]!;
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT create_sale');
        if (isUniqueViolation(err, 'invoices_issuer_organization_id_reference_key')) {
          throw new ApiError('CONFLICT', 'This reference is already used', {
            reason: 'REFERENCE_IN_USE',
          });
        }
        throw err;
      }
      const link = await db.query<{ id: string; expires_at: Date }>(
        `INSERT INTO app.payment_links (invoice_id, expires_at, created_by_user_id)
         VALUES ($1, $2, $3) RETURNING id, expires_at`,
        [invoice.id, invoice.expires_at, userId],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'SALE_CREATED',
          objectType: 'invoice',
          objectId: invoice.id,
          correlationId,
          details: { organization_id: input.organizationId, location_id: input.locationId },
        },
        db,
      );
      const token = signPaymentLink(this.config.paymentLinkKey, link.rows[0]!.id);
      return {
        ...(await this.businessView(db, m, invoice)),
        payment_link: {
          token,
          uri: paymentLinkUri(token),
          expires_at: link.rows[0]!.expires_at.toISOString(),
        },
      };
    });
  }

  /** The till's expected payments (spec ch. 8): a cashier sees its own location only. */
  async listForOrganization(
    userId: string,
    orgId: string,
    filter: { locationId?: string | undefined; status?: string | undefined; limit: number },
  ) {
    const m = await this.orgs.require(userId, orgId, 'org.view');
    const scope = scopeOf(m);
    if (scope && filter.locationId && filter.locationId !== scope) {
      throw new ApiError('NOT_FOUND', 'Not found');
    }
    const { rows } = await this.pool.query<InvoiceRow>(
      `SELECT * FROM app.invoices
        WHERE issuer_organization_id = $1
          AND ($2::uuid IS NULL OR location_id = $2)
          AND ($3::text IS NULL OR status = $3)
        ORDER BY created_at DESC, id DESC
        LIMIT $4`,
      [orgId, scope ?? filter.locationId ?? null, filter.status ?? null, filter.limit],
    );
    const invoices = [];
    for (const r of rows) invoices.push(await this.businessView(this.pool, m, r));
    return { invoices };
  }

  /** Payments received by the organization (confirmed collections), scoped like the invoices. */
  async collections(
    userId: string,
    orgId: string,
    filter: { locationId?: string | undefined; limit: number },
  ) {
    const m = await this.orgs.require(userId, orgId, 'org.view');
    const scope = scopeOf(m);
    if (scope && filter.locationId && filter.locationId !== scope) {
      throw new ApiError('NOT_FOUND', 'Not found');
    }
    const location = scope ?? filter.locationId ?? null;
    const { rows } = await this.pool.query<{
      id: string;
      operation_type: string;
      currency: string;
      principal_minor: string;
      completed_at: Date;
      location_id: string | null;
      invoice_id: string | null;
      reference: string | null;
      given_name: string | null;
      family_name: string | null;
      payer_number: string;
      biller_status: string | null;
      refunded_minor: string;
    }>(
      `SELECT o.id, o.operation_type, o.currency, o.principal_minor, o.completed_at,
              coalesce(o.merchant_location_id, i.location_id) AS location_id, o.invoice_id,
              i.reference, pp.given_name, pp.family_name, pa.account_number AS payer_number,
              ip.biller_status,
              (SELECT coalesce(sum(r.principal_minor), 0) FROM app.refund_orders r
                WHERE r.original_order_id = o.id AND r.status = 'COMPLETED')::text AS refunded_minor
         FROM app.payment_orders o
         JOIN app.payment_accounts org_pa ON org_pa.id = o.payee_account_id AND org_pa.organization_id = $1
         JOIN app.payment_accounts pa ON pa.id = o.payer_account_id
         LEFT JOIN app.person_profiles pp ON pp.user_id = pa.user_id
         LEFT JOIN app.invoices i ON i.id = o.invoice_id
         LEFT JOIN app.invoice_payments ip ON ip.order_id = o.id
        WHERE o.status = 'COMPLETED'
          AND ($2::uuid IS NULL OR coalesce(o.merchant_location_id, i.location_id) = $2)
        ORDER BY o.completed_at DESC, o.id DESC
        LIMIT $3`,
      [orgId, location, filter.limit],
    );
    return {
      collections: rows.map((r) => ({
        // The server's order id: a cashier checks this, never a screenshot (spec ch. 7).
        payment_reference: r.id,
        operation_type: r.operation_type,
        currency: r.currency,
        amount_minor: r.principal_minor,
        completed_at: r.completed_at.toISOString(),
        location_id: r.location_id,
        invoice_id: r.invoice_id,
        invoice_reference: r.reference,
        payer: {
          display_name: r.given_name ? displayName(r.given_name, r.family_name!) : null,
          account_number_masked: maskAccountNumber(r.payer_number),
        },
        biller_confirmation: billerConfirmation(r.biller_status),
        // Refunds completed so far (principal only); what remains refundable is the difference.
        refunded_minor: r.refunded_minor,
      })),
    };
  }

  // ------------------------------------------------------------------------------------------

  private async publicLookup(db: Queryable, userId: string, invoice: InvoiceRow) {
    const issuer = await this.issuer(db, invoice.id);
    const name = issuerName(issuer);
    // The payee is recorded even for an invoice that is paid already: the quote then says why it
    // cannot be paid (INVOICE_NOT_PAYABLE) instead of a vague refusal.
    const usable = issuer.org_status === 'ACTIVE' && issuer.account_status === 'ACTIVE';
    const masked = issuer.account_number ? maskAccountNumber(issuer.account_number) : null;
    const lookup = await this.recordLookup(
      db,
      userId,
      usable ? { accountId: issuer.account_id!, name, masked: masked! } : null,
      invoice.id,
    );
    return {
      beneficiary_lookup_id: lookup.id,
      display_name: name,
      account_number_masked: masked,
      currency: invoice.currency,
      expires_at: lookup.expires_at.toISOString(),
      invoice: publicInvoiceView(invoice, issuer),
    };
  }

  private async recordLookup(
    db: Queryable,
    userId: string,
    target: { accountId: string; name: string; masked: string } | null,
    invoiceId: string | null,
  ) {
    const { rows } = await db.query<{ id: string; expires_at: Date }>(
      `INSERT INTO app.beneficiary_lookups (requester_user_id, payee_account_id, display_name,
         masked_number, expires_at, source, invoice_id)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), 'INVOICE', $6)
       RETURNING id, expires_at`,
      [
        userId,
        target?.accountId ?? null,
        target?.name ?? null,
        target?.masked ?? null,
        PAYMENTS_POLICY.beneficiaryLookupTtlSeconds,
        invoiceId,
      ],
    );
    return rows[0]!;
  }

  private async issuer(db: Queryable, invoiceId: string): Promise<IssuerRow> {
    return (await db.query<IssuerRow>(ISSUER_SELECT, [invoiceId])).rows[0]!;
  }

  private async businessView(db: Queryable, m: Membership, r: InvoiceRow) {
    const payments = await db.query<{
      order_id: string;
      amount_minor: string;
      biller_status: string;
      created_at: Date;
    }>(
      `SELECT order_id, amount_minor, biller_status, created_at FROM app.invoice_payments
        WHERE invoice_id = $1 ORDER BY created_at, id`,
      [r.id],
    );
    return {
      invoice_id: r.id,
      kind: r.kind,
      category: r.category,
      reference: r.reference,
      label: r.public_label,
      location_id: r.location_id,
      till_id: r.till_id,
      currency: r.currency,
      amount_minor: r.amount_minor,
      paid_minor: r.paid_minor,
      remaining_minor: remainingOf(r).toString(),
      allow_partial: r.allow_partial,
      status: r.status,
      payable: payable(r),
      expires_at: r.expires_at?.toISOString() ?? null,
      created_at: r.created_at.toISOString(),
      // Private details of a bill: owners and managers of the issuer only.
      private_details: can(m.role, 'locations.view_all') ? r.private_details : null,
      payments: payments.rows.map((p) => ({
        payment_reference: p.order_id,
        amount_minor: p.amount_minor,
        recorded_at: p.created_at.toISOString(),
        biller_confirmation: billerConfirmation(p.biller_status),
      })),
    };
  }
}

/** The one location a cashier may see, or null for roles that see them all. */
function scopeOf(m: Membership): string | null {
  return can(m.role, 'locations.view_all') ? null : m.locationId;
}

function issuerName(i: IssuerRow): string {
  const org = i.biller_name ?? i.trade_name ?? i.legal_name;
  return i.location_name ? `${org} · ${i.location_name}` : org;
}

/** pg returns a DATE as local midnight. */
function isoDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function billerConfirmation(status: string | null) {
  return status ?? 'NOT_REQUIRED';
}

/** What any payer sees (spec ch. 9): issuer, reference, label, amounts. Never private details. */
function publicInvoiceView(r: InvoiceRow, issuer: IssuerRow) {
  return {
    invoice_id: r.id,
    kind: r.kind,
    category: r.category,
    reference: r.reference,
    label: r.public_label,
    issuer: {
      display_name: issuerName(issuer),
      account_number_masked: issuer.account_number
        ? maskAccountNumber(issuer.account_number)
        : null,
      // A biller's answer, or a request made by a verified organization on AURELIUS (spec ch. 9:
      // show the limits of the verification).
      verification: r.kind === 'BILL' ? 'BILLER_CONFIRMED' : 'ISSUED_BY_VERIFIED_ORGANIZATION',
    },
    currency: r.currency,
    amount_minor: r.amount_minor,
    paid_minor: r.paid_minor,
    remaining_minor: remainingOf(r).toString(),
    allow_partial: r.allow_partial,
    due_date: r.due_date ? isoDate(r.due_date) : null,
    expires_at: r.expires_at?.toISOString() ?? null,
    status: r.status,
    payable: payable(r),
    simulation: r.kind === 'BILL' ? issuer.biller_simulation === true : false,
  };
}

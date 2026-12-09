import { randomInt, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { stableStringify } from '../common/stable-json.js';
import { LedgerService } from '../ledger/ledger.service.js';
import type { PostingLine } from '../ledger/ledger.types.js';
import { businessDate } from '../payments/authorization.service.js';
import { displayName, maskAccountNumber } from '../payments/beneficiaries.service.js';
import { price } from '../payments/pricing.js';
import { PricingService } from '../payments/pricing.service.js';
import { type StoredTax, taxesView } from '../payments/views.js';
import { PG_POOL } from '../tokens.js';
import { FundingMethodsService } from './funding-methods.service.js';
import { INBOUND_POLICY, inboundLimitsFor } from './topups.policy.js';

export const INBOUND_PURPOSES = [
  'FAMILY_SUPPORT',
  'EDUCATION',
  'HEALTH',
  'HOUSING',
  'GIFT',
  'OTHER',
] as const;

export interface InboundQuoteInput {
  partner_transfer_id: string;
  account_number: string;
  receive_currency: string;
  receive_amount_minor: string;
  source_currency: string;
  source_amount_minor: string;
  partner_fee_minor: string;
  fx_rate: string;
  sender_name: string;
  sender_country: string;
  purpose: (typeof INBOUND_PURPOSES)[number];
}

interface InboundRow {
  id: string;
  reference: string;
  connector: string;
  partner_transfer_id: string;
  user_id: string;
  payment_account_id: string;
  customer_ledger_account_id: string;
  country: string;
  currency: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  total_minor: string;
  taxes: StoredTax[];
  placeholder_pricing: boolean;
  source_currency: string;
  source_amount_minor: string;
  partner_fee_minor: string;
  fx_rate: string;
  sender_name: string;
  sender_country: string;
  purpose: string;
  status: 'QUOTED' | 'CREDITED';
  fx_proof_reference: string | null;
  journal_transaction_id: string | null;
  simulation: boolean;
  quote_expires_at: Date;
  credited_at: Date | null;
  created_at: Date;
}

interface Beneficiary {
  id: string;
  user_id: string;
  country: string;
  currency: string;
  legal_entity: string;
  ledger_account_id: string;
  given_name: string;
  family_name: string;
}

/** Who reads the monthly report: finance, compliance and audit (the BEAC report is theirs). */
const REPORT_READERS = ['FINANCE', 'COMPLIANCE', 'AUDITOR'];

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const newReference = () =>
  `IN-${Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')}`;

/**
 * Inbound transfers from the diaspora through a licensed corridor partner (spec ch. 12, ADR-0031).
 * The partner checks the beneficiary, asks for a quote that keeps both currencies, and confirms
 * with its proof of repatriated foreign currency; only then is the account credited, in XAF only.
 */
@Injectable()
export class InboundTransfersService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly methods: FundingMethodsService,
    private readonly pricing: PricingService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  /** The partner checks that an AP account can receive, and shows the sender a masked name. */
  async checkBeneficiary(accountNumber: string, connectorName: string) {
    const b = await this.beneficiary(this.pool, accountNumber);
    if (!b) throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive transfers');
    await this.requireOpen(this.pool, b.country, connectorName);
    return {
      account_number_masked: maskAccountNumber(accountNumber),
      display_name: displayName(b.given_name, b.family_name),
      country: b.country,
      currency: b.currency,
      can_receive: true,
      simulation: true,
    };
  }

  /**
   * A quote for one partner transfer: Aurelius Pay prices its own side in XAF; the source side is
   * the partner's declaration. The same partner identifier with the same request returns the same
   * quote; with another request it is IDEMPOTENCY_CONFLICT.
   */
  async quote(input: InboundQuoteInput, connectorName: string) {
    return inTransaction(this.pool, async (db) => {
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('inbound-quote:' || $1 || ':' || $2, 0))",
        [connectorName, input.partner_transfer_id],
      );
      const existing = await db.query<InboundRow>(
        'SELECT * FROM app.inbound_transfers WHERE connector = $1 AND partner_transfer_id = $2',
        [connectorName, input.partner_transfer_id],
      );
      if (existing.rows[0]) {
        const r = existing.rows[0];
        const account = await db.query<{ account_number: string }>(
          'SELECT account_number FROM app.payment_accounts WHERE id = $1',
          [r.payment_account_id],
        );
        if (
          stableStringify(quoteInputOf(r, account.rows[0]!.account_number)) !==
          stableStringify(input)
        ) {
          throw new ApiError('IDEMPOTENCY_CONFLICT', 'Another transfer has this identifier');
        }
        return partnerView(r);
      }
      const b = await this.beneficiary(db, input.account_number);
      if (!b)
        throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive transfers');
      await this.requireOpen(db, b.country, connectorName);
      if (input.receive_currency !== b.currency) {
        throw new ApiError('VALIDATION_FAILED', 'The account receives another currency', {
          fields: ['receive_currency'],
        });
      }
      if (input.source_currency === b.currency) {
        throw new ApiError('VALIDATION_FAILED', 'An inbound transfer comes from another currency', {
          fields: ['source_currency'],
        });
      }
      const amount = BigInt(input.receive_amount_minor);
      const limits = inboundLimitsFor(b.country, b.currency);
      if (!limits) {
        throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
          component: 'LIMITS',
        });
      }
      if (amount > limits.perOperationMinor)
        throw limitExceeded('PER_OPERATION', limits.perOperationMinor);
      const rules = await this.pricing.resolve(
        {
          operationType: 'INBOUND_TRANSFER',
          country: b.country,
          currency: b.currency,
          principalMinor: amount,
        },
        db,
      );
      const p = price(amount, rules.fee, rules.taxes);
      const taxes: StoredTax[] = p.taxes.map((t) => ({
        tax_rule_id: t.taxRuleId,
        tax_code: t.taxCode,
        version: t.version,
        collector: t.collector,
        base: t.base,
        amount_minor: t.amountMinor.toString(),
      }));
      const id = randomUUID();
      await db.query(
        `INSERT INTO app.inbound_transfers (id, reference, connector, partner_transfer_id, user_id,
           payment_account_id, customer_ledger_account_id, country, currency, principal_minor,
           fee_minor, tax_total_minor, total_minor, fee_rule_id, taxes, placeholder_pricing,
           source_currency, source_amount_minor, partner_fee_minor, fx_rate, sender_name,
           sender_country, purpose, simulation, quote_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
                 $19, $20, $21, $22, $23, $24, now() + make_interval(secs => $25))`,
        [
          id,
          newReference(),
          connectorName,
          input.partner_transfer_id,
          b.user_id,
          b.id,
          b.ledger_account_id,
          b.country,
          b.currency,
          p.principalMinor.toString(),
          p.feeMinor.toString(),
          p.taxTotalMinor.toString(),
          p.totalDebitMinor.toString(),
          rules.fee.id,
          JSON.stringify(taxes),
          rules.fee.placeholder || rules.taxes.some((t) => t.placeholder),
          input.source_currency,
          input.source_amount_minor,
          input.partner_fee_minor,
          input.fx_rate,
          input.sender_name,
          input.sender_country,
          input.purpose,
          connectorName === 'SIMULATED',
          INBOUND_POLICY.quoteTtlSeconds,
        ],
      );
      return partnerView((await this.row(db, id))!);
    });
  }

  /**
   * The partner confirms a quoted transfer with its proof of repatriated foreign currency. The
   * daily limit is checked under the account's lock, then the account is credited once. A resent
   * confirmation with the same proof is answered as before.
   */
  async confirm(
    id: string,
    input: { partner_transfer_id: string; fx_proof_reference: string },
    connectorName: string,
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const first = await this.row(db, id);
      if (
        !first ||
        first.connector !== connectorName ||
        first.partner_transfer_id !== input.partner_transfer_id
      ) {
        throw new ApiError('NOT_FOUND', 'Not found');
      }
      const account = (
        await db.query<{ legal_entity: string; status: string }>(
          `SELECT legal_entity, status FROM app.payment_accounts WHERE id = $1 FOR UPDATE`,
          [first.payment_account_id],
        )
      ).rows[0]!;
      const t = (await this.row(db, id, true))!;
      if (t.status === 'CREDITED') {
        if (t.fx_proof_reference !== input.fx_proof_reference) {
          throw new ApiError(
            'IDEMPOTENCY_CONFLICT',
            'This transfer was confirmed with another proof',
          );
        }
        return { ...partnerView(t), replayed: true };
      }
      if (t.quote_expires_at.getTime() <= Date.now()) {
        throw new ApiError('QUOTE_EXPIRED', 'This quote has expired; request a new one');
      }
      if (account.status !== 'ACTIVE') {
        throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive transfers');
      }
      await this.requireOpen(db, t.country, connectorName);
      const limits = inboundLimitsFor(t.country, t.currency);
      if (!limits) {
        throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
          component: 'LIMITS',
        });
      }
      const today = await db.query<{ total: string }>(
        `SELECT coalesce(sum(principal_minor), 0)::text AS total FROM app.inbound_transfers
          WHERE payment_account_id = $1 AND status = 'CREDITED'
            AND (credited_at AT TIME ZONE app.account_time_zone($1))::date
              = (now() AT TIME ZONE app.account_time_zone($1))::date`,
        [t.payment_account_id],
      );
      if (BigInt(today.rows[0]!.total) + BigInt(t.principal_minor) > limits.dailyMinor) {
        throw limitExceeded('DAILY', limits.dailyMinor);
      }
      const posted = await this.ledger.post(
        {
          reference: `inbound-transfer:${t.id}`,
          legalEntity: account.legal_entity,
          currency: t.currency,
          businessDate: await businessDate(db),
          originOrderRef: t.id,
          lines: await this.postingLines(db, t, account.legal_entity),
        },
        db,
      );
      await db.query(
        `UPDATE app.inbound_transfers SET status = 'CREDITED', fx_proof_reference = $2,
           journal_transaction_id = $3, credited_at = now()
         WHERE id = $1`,
        [t.id, input.fx_proof_reference, posted.transactionId],
      );
      await this.audit.record(
        {
          actorUserId: null,
          action: 'INBOUND_TRANSFER_CREDITED',
          objectType: 'inbound_transfer',
          objectId: t.id,
          correlationId,
          details: { connector: connectorName, simulation: t.simulation },
        },
        db,
      );
      return { ...partnerView((await this.row(db, t.id))!), replayed: false };
    });
  }

  /** The beneficiary's own received transfers (the sender's name masked). */
  async listForUser(userId: string) {
    const { rows } = await this.pool.query<InboundRow>(
      `SELECT * FROM app.inbound_transfers WHERE user_id = $1 AND status = 'CREDITED'
        ORDER BY credited_at DESC LIMIT 20`,
      [userId],
    );
    return { inbound_transfers: rows.map(customerView) };
  }

  async getForUser(userId: string, id: string) {
    const { rows } = await this.pool.query<InboundRow>(
      `SELECT * FROM app.inbound_transfers WHERE id = $1 AND user_id = $2 AND status = 'CREDITED'`,
      [id, userId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return customerView(rows[0]);
  }

  /**
   * The monthly report of credited inbound transfers (BEAC instruction of 5 May 2026): one line
   * per operation file, and totals per partner and currency pair, never adding currencies.
   */
  async monthlyReport(staffUserId: string, month: string) {
    const roles = await this.pool.query<{ role: string }>(
      `SELECT g.role FROM app.staff_role_grants g
         JOIN app.staff_members m ON m.user_id = g.staff_user_id
        WHERE g.staff_user_id = $1 AND g.revoked_at IS NULL AND m.status = 'ACTIVE'`,
      [staffUserId],
    );
    if (!roles.rows.some((r) => REPORT_READERS.includes(r.role))) {
      throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    }
    const { rows } = await this.pool.query<InboundRow & { account_number: string }>(
      `SELECT t.*, a.account_number FROM app.inbound_transfers t
         JOIN app.payment_accounts a ON a.id = t.payment_account_id
        WHERE t.status = 'CREDITED'
          AND t.credited_at >= ($1 || '-01')::date AND t.credited_at < ($1 || '-01')::date + interval '1 month'
        ORDER BY t.credited_at`,
      [month],
    );
    const totals = new Map<
      string,
      {
        connector: string;
        source_currency: string;
        currency: string;
        count: number;
        source: bigint;
        received: bigint;
        owed: bigint;
      }
    >();
    for (const r of rows) {
      const k = `${r.connector}|${r.source_currency}|${r.currency}`;
      const tot = totals.get(k) ?? {
        connector: r.connector,
        source_currency: r.source_currency,
        currency: r.currency,
        count: 0,
        source: 0n,
        received: 0n,
        owed: 0n,
      };
      tot.count += 1;
      tot.source += BigInt(r.source_amount_minor);
      tot.received += BigInt(r.principal_minor);
      tot.owed += BigInt(r.total_minor);
      totals.set(k, tot);
    }
    return {
      month,
      operations: rows.map((r) => ({
        reference: r.reference,
        connector: r.connector,
        partner_transfer_id: r.partner_transfer_id,
        credited_at: r.credited_at!.toISOString(),
        beneficiary_account_masked: maskAccountNumber(r.account_number),
        sender_name: maskName(r.sender_name),
        sender_country: r.sender_country,
        purpose: r.purpose,
        source_currency: r.source_currency,
        source_amount_minor: r.source_amount_minor,
        partner_fee_minor: r.partner_fee_minor,
        fx_rate: r.fx_rate,
        currency: r.currency,
        received_minor: r.principal_minor,
        fee_minor: r.fee_minor,
        tax_total_minor: r.tax_total_minor,
        owed_by_partner_minor: r.total_minor,
        fx_proof_reference: r.fx_proof_reference,
        simulation: r.simulation,
      })),
      totals: [...totals.values()].map((t) => ({
        connector: t.connector,
        source_currency: t.source_currency,
        currency: t.currency,
        count: t.count,
        source_amount_minor: t.source.toString(),
        received_minor: t.received.toString(),
        owed_by_partner_minor: t.owed.toString(),
      })),
      simulation: rows.some((r) => r.simulation),
    };
  }

  /** The partner owes the XAF total; the customer receives the principal; fee and taxes apart. */
  private async postingLines(
    db: Queryable,
    t: InboundRow,
    legalEntity: string,
  ): Promise<PostingLine[]> {
    const receivable = await this.ledger.systemAccount(
      {
        legalEntity,
        currency: t.currency,
        family: 'SETTLEMENT_IN_PROGRESS',
        code: `SETTLEMENT_IN_PROGRESS:CORRIDOR:${t.connector}`,
      },
      db,
    );
    const lines: PostingLine[] = [
      {
        accountId: receivable,
        side: 'DEBIT',
        amountMinor: BigInt(t.total_minor),
        businessRef: 'PARTNER_RECEIVABLE',
      },
      {
        accountId: t.customer_ledger_account_id,
        side: 'CREDIT',
        amountMinor: BigInt(t.principal_minor),
        businessRef: 'INBOUND_PRINCIPAL',
      },
    ];
    const fee = BigInt(t.fee_minor);
    if (fee > 0n) {
      const feeAccount = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: t.currency,
          family: 'FEE_REVENUE',
          code: 'FEE_REVENUE:INBOUND_TRANSFER',
        },
        db,
      );
      lines.push({ accountId: feeAccount, side: 'CREDIT', amountMinor: fee, businessRef: 'FEE' });
    }
    for (const tax of t.taxes) {
      const amount = BigInt(tax.amount_minor);
      if (amount === 0n) continue;
      const taxAccount = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: t.currency,
          family: 'TAX_PAYABLE',
          code: `TAX_PAYABLE:${tax.tax_code}:${tax.collector}`,
        },
        db,
      );
      lines.push({
        accountId: taxAccount,
        side: 'CREDIT',
        amountMinor: amount,
        businessRef: `TAX:${tax.tax_code}@${tax.version}`,
      });
    }
    return lines;
  }

  /** A personal, active account (business accounts receive through invoices). */
  private async beneficiary(
    db: Queryable,
    accountNumber: string,
  ): Promise<Beneficiary | undefined> {
    const { rows } = await db.query<Beneficiary>(
      `SELECT pa.id, pa.user_id, pa.country, pa.currency, pa.legal_entity, pa.ledger_account_id,
              pp.given_name, pp.family_name
         FROM app.payment_accounts pa
         JOIN app.users u ON u.id = pa.user_id AND u.status = 'ACTIVE'
         JOIN app.person_profiles pp ON pp.user_id = pa.user_id
        WHERE pa.account_number = $1 AND pa.status = 'ACTIVE' AND pa.ledger_account_id IS NOT NULL`,
      [accountNumber],
    );
    return rows[0];
  }

  /** The partner's method must be open in the beneficiary's country with this connector. */
  private async requireOpen(db: Queryable, country: string, connectorName: string) {
    const connector = await this.methods.require(country, 'CORRIDOR_PARTNER', db);
    if (connector.name !== connectorName) {
      throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
        component: 'FUNDING_METHOD',
      });
    }
  }

  private async row(db: Queryable, id: string, lock = false): Promise<InboundRow | undefined> {
    const { rows } = await db.query<InboundRow>(
      `SELECT * FROM app.inbound_transfers WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
    return rows[0];
  }
}

function quoteInputOf(r: InboundRow, accountNumber: string): InboundQuoteInput {
  return {
    partner_transfer_id: r.partner_transfer_id,
    account_number: accountNumber,
    receive_currency: r.currency,
    receive_amount_minor: r.principal_minor,
    source_currency: r.source_currency,
    source_amount_minor: r.source_amount_minor,
    partner_fee_minor: r.partner_fee_minor,
    fx_rate: r.fx_rate,
    sender_name: r.sender_name,
    sender_country: r.sender_country,
    purpose: r.purpose as InboundQuoteInput['purpose'],
  };
}

/** Both currencies, as the spec asks for an international quote (ch. 7, 12). */
function partnerView(r: InboundRow) {
  return {
    inbound_transfer_id: r.id,
    reference: r.reference,
    partner_transfer_id: r.partner_transfer_id,
    status: r.status,
    source: {
      currency: r.source_currency,
      amount_minor: r.source_amount_minor,
      partner_fee_minor: r.partner_fee_minor,
      fx_rate: r.fx_rate,
    },
    currency: r.currency,
    received_minor: r.principal_minor,
    fee_minor: r.fee_minor,
    taxes: taxesView(r.taxes),
    tax_total_minor: r.tax_total_minor,
    /** What the partner owes Aurelius Pay for this transfer, in the received currency. */
    owed_by_partner_minor: r.total_minor,
    quote_expires_at: r.quote_expires_at.toISOString(),
    credited: r.status === 'CREDITED',
    credited_at: r.credited_at?.toISOString() ?? null,
    simulation: r.simulation || r.placeholder_pricing,
  };
}

function customerView(r: InboundRow) {
  return {
    inbound_transfer_id: r.id,
    reference: r.reference,
    sender_name: maskName(r.sender_name),
    sender_country: r.sender_country,
    purpose: r.purpose,
    source_currency: r.source_currency,
    source_amount_minor: r.source_amount_minor,
    fx_rate: r.fx_rate,
    currency: r.currency,
    received_minor: r.principal_minor,
    credited_at: r.credited_at!.toISOString(),
    simulation: r.simulation || r.placeholder_pricing,
  };
}

/** "Jean-Paul Mbarga" → "Jean-Paul M.": enough to recognize a relative, never the full name. */
export function maskName(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return `${parts[0]!.slice(0, 1)}.`;
  return `${parts[0]} ${parts
    .slice(1)
    .map((p) => `${p.slice(0, 1)}.`)
    .join(' ')}`;
}

function limitExceeded(limit: string, max: bigint): ApiError {
  return new ApiError('LIMIT_EXCEEDED', 'This transfer exceeds a limit of the account', {
    limit,
    max_minor: max.toString(),
  });
}

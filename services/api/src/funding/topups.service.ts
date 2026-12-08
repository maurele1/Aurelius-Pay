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
import { price } from '../payments/pricing.js';
import { PricingService } from '../payments/pricing.service.js';
import { type StoredTax, taxesView } from '../payments/views.js';
import { PG_POOL } from '../tokens.js';
import type { CardChargeback, FundingNotice } from './funding.connector.js';
import { FundingMethodsService } from './funding-methods.service.js';
import { TOPUPS_POLICY, topupLimitsFor } from './topups.policy.js';

/** Mobile money (step 2, ADR-0029) and card through the acquirer's page (step 3, ADR-0030). */
export const TOPUP_METHODS = ['MTN_MOMO', 'ORANGE_MONEY', 'CARD'] as const;
export type TopupMethod = (typeof TOPUP_METHODS)[number];

/** Fees and taxes of a card top-up are priced apart: card acquiring is not mobile money. */
const operationTypeOf = (m: TopupMethod) => (m === 'CARD' ? 'CARD_TOPUP' : 'WALLET_TOPUP');

type TopupStatus = 'QUOTED' | 'PENDING' | 'SUCCEEDED' | 'FAILED';

interface TopupRow {
  id: string;
  reference: string;
  user_id: string;
  payment_account_id: string;
  customer_ledger_account_id: string;
  country: string;
  method: TopupMethod;
  connector: string;
  currency: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  total_minor: string;
  fee_rule_id: string;
  taxes: StoredTax[];
  placeholder_pricing: boolean;
  payer_phone: string | null;
  hosted_page_url: string | null;
  charged_back: boolean;
  status: TopupStatus;
  provider_reference: string | null;
  journal_transaction_id: string | null;
  simulation: boolean;
  quote_expires_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

interface AccountRow {
  id: string;
  status: string;
  country: string;
  currency: string;
  legal_entity: string;
  ledger_account_id: string | null;
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const newReference = () =>
  `TU-${Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')}`;

/**
 * Top-up of an account by MTN MoMo or Orange Money (spec ch. 12, ADR-0029). The server prices the
 * top-up from approved rules; the customer starts it; the provider asks the payer to approve on the
 * phone with the provider's own PIN (the account is credited, not debited, so no PIN of ours). Only
 * the provider's verified notice of success credits the account, once, on the ledger.
 */
@Injectable()
export class TopupsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly methods: FundingMethodsService,
    private readonly pricing: PricingService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  /** POST /wallet-topups: a priced quote, nothing started. */
  async quote(
    userId: string,
    input: {
      accountId: string;
      method: TopupMethod;
      amountMinor: bigint;
      payerPhone: string | null;
    },
  ) {
    return inTransaction(this.pool, async (db) => {
      const account = await this.ownedAccount(db, userId, input.accountId);
      if (input.method === 'CARD') await this.refuseOwedChargeback(db, account.id);
      // The method must be open in the account's country (a closed one is "not available yet").
      const connector = await this.methods.require(account.country, input.method, db);
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('topup-quote:' || $1, 0))", [
        userId,
      ]);
      const recent = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.wallet_topups
          WHERE user_id = $1 AND created_at > now() - interval '1 hour'`,
        [userId],
      );
      if (recent.rows[0]!.n >= TOPUPS_POLICY.quotesPerHour) {
        throw new ApiError('RATE_LIMITED', 'Too many top-up requests; try again later');
      }
      const limits = topupLimitsFor(account.country, account.currency);
      if (!limits) {
        throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
          component: 'LIMITS',
        });
      }
      if (input.amountMinor > limits.perOperationMinor) {
        throw limitExceeded('PER_OPERATION', limits.perOperationMinor);
      }
      const rules = await this.pricing.resolve(
        {
          operationType: operationTypeOf(input.method),
          country: account.country,
          currency: account.currency,
          principalMinor: input.amountMinor,
        },
        db,
      );
      const b = price(input.amountMinor, rules.fee, rules.taxes);
      const taxes: StoredTax[] = b.taxes.map((t) => ({
        tax_rule_id: t.taxRuleId,
        tax_code: t.taxCode,
        version: t.version,
        collector: t.collector,
        base: t.base,
        amount_minor: t.amountMinor.toString(),
      }));
      const id = randomUUID();
      await db.query(
        `INSERT INTO app.wallet_topups (id, reference, user_id, payment_account_id,
           customer_ledger_account_id, country, method, connector, currency, principal_minor,
           fee_minor, tax_total_minor, total_minor, fee_rule_id, taxes, placeholder_pricing,
           payer_phone, simulation, quote_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
                 now() + make_interval(secs => $19))`,
        [
          id,
          newReference(),
          userId,
          account.id,
          account.ledger_account_id,
          account.country,
          input.method,
          connector.name,
          account.currency,
          b.principalMinor.toString(),
          b.feeMinor.toString(),
          b.taxTotalMinor.toString(),
          b.totalDebitMinor.toString(),
          rules.fee.id,
          JSON.stringify(taxes),
          rules.fee.placeholder || rules.taxes.some((t) => t.placeholder),
          input.payerPhone,
          connector.simulation,
          TOPUPS_POLICY.quoteTtlSeconds,
        ],
      );
      return view((await this.row(db, id))!);
    });
  }

  /**
   * POST /wallet-topups/{id}/start: checks the limits under the account's lock, marks the top-up
   * PENDING, then asks the provider to collect. Nothing is credited here.
   */
  async start(userId: string, id: string, correlationId: string | null) {
    const claimed = await inTransaction(this.pool, async (db) => {
      const r = await this.row(db, id);
      if (!r || r.user_id !== userId) throw new ApiError('NOT_FOUND', 'Not found');
      // Top-ups of one account are checked one at a time: the account row is the lock.
      const account = await this.ownedAccount(db, userId, r.payment_account_id, true);
      const locked = (await this.row(db, id, true))!;
      if (locked.status !== 'QUOTED') {
        throw new ApiError('CONFLICT', 'This top-up was already started', {
          status: locked.status,
        });
      }
      if (locked.quote_expires_at.getTime() <= Date.now()) {
        throw new ApiError('QUOTE_EXPIRED', 'This quote has expired; request a new one');
      }
      const connector = await this.methods.require(account.country, locked.method, db);
      if (locked.method === 'CARD') await this.refuseOwedChargeback(db, account.id);
      const limits = topupLimitsFor(account.country, account.currency);
      if (!limits) {
        throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
          component: 'LIMITS',
        });
      }
      const { rows } = await db.query<{ pending: number; today: string }>(
        `SELECT count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
                coalesce(sum(principal_minor) FILTER (
                  WHERE (started_at AT TIME ZONE app.account_time_zone($1))::date
                      = (now() AT TIME ZONE app.account_time_zone($1))::date), 0)::text AS today
           FROM app.wallet_topups
          WHERE payment_account_id = $1 AND status IN ('PENDING', 'SUCCEEDED')`,
        [account.id],
      );
      if (rows[0]!.pending >= TOPUPS_POLICY.maxPendingPerAccount) {
        throw new ApiError('CONFLICT', 'Approve or cancel your pending top-ups first', {
          reason: 'TOO_MANY_PENDING',
        });
      }
      if (BigInt(rows[0]!.today) + BigInt(locked.principal_minor) > limits.dailyMinor) {
        throw limitExceeded('DAILY', limits.dailyMinor);
      }
      await db.query(
        `UPDATE app.wallet_topups SET status = 'PENDING', started_at = now() WHERE id = $1`,
        [id],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'WALLET_TOPUP_STARTED',
          objectType: 'wallet_topup',
          objectId: id,
          correlationId,
          details: { method: locked.method, simulation: locked.simulation },
        },
        db,
      );
      return { t: locked, connector };
    });
    const { t, connector } = claimed;

    // The provider is called outside the transaction. If it refuses, the top-up fails at once;
    // if it never answers, the top-up stays PENDING until the provider's notice.
    let next: { kind: 'APPROVE_ON_PHONE' } | { kind: 'HOSTED_PAGE'; url: string };
    try {
      const started = await connector.startCollection({
        method: t.method,
        reference: t.reference,
        currency: t.currency,
        amountMinor: BigInt(t.total_minor),
        payerPhone: t.payer_phone ?? undefined,
      });
      await this.pool.query(
        `UPDATE app.wallet_topups SET provider_reference = $2, hosted_page_url = $3
          WHERE id = $1 AND provider_reference IS NULL`,
        [
          id,
          started.providerReference,
          started.next.kind === 'HOSTED_PAGE' ? started.next.url : null,
        ],
      );
      next = started.next;
    } catch {
      await this.pool.query(
        `UPDATE app.wallet_topups SET status = 'FAILED', completed_at = now()
          WHERE id = $1 AND status = 'PENDING'`,
        [id],
      );
      throw new ApiError('PROVIDER_UNKNOWN', 'The provider did not accept this top-up');
    }
    return { ...view((await this.row(this.pool, id))!), next };
  }

  async get(userId: string, id: string) {
    const r = await this.row(this.pool, id);
    if (!r || r.user_id !== userId) throw new ApiError('NOT_FOUND', 'Not found');
    return view(r);
  }

  async list(userId: string) {
    const { rows } = await this.pool.query<TopupRow>(
      `SELECT ${SELECT_TOPUP} WHERE t.user_id = $1 AND t.status <> 'QUOTED'
        ORDER BY t.created_at DESC LIMIT 20`,
      [userId],
    );
    return { wallet_topups: rows.map(view) };
  }

  /**
   * A provider's notice (verified by the caller). Every notice is kept. Only an exact match of a
   * PENDING top-up (method, currency, total, provider reference) changes it: SUCCEEDED credits the
   * account on the ledger, FAILED records the failure. A resent notice is answered as before.
   */
  async applyNotice(notice: FundingNotice, connectorName: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('funding-notice:' || $1, 0))", [
        notice.notice_id,
      ]);
      const seen = await db.query<{
        outcome: string;
        wallet_topup_id: string | null;
        fields: string;
      }>(
        `SELECT outcome, wallet_topup_id,
                jsonb_build_object('method', method, 'reference', reference,
                  'provider_reference', provider_reference, 'status', status,
                  'currency', currency, 'amount_minor', amount_minor::text)::text AS fields
           FROM app.funding_notices WHERE notice_id = $1`,
        [notice.notice_id],
      );
      if (seen.rows[0]) {
        const s = seen.rows[0];
        const fields: Record<string, unknown> = { ...notice };
        delete fields.notice_id;
        if (stableStringify(JSON.parse(s.fields)) !== stableStringify(fields)) {
          throw new ApiError('IDEMPOTENCY_CONFLICT', 'Another notice has this identifier');
        }
        return noticeView(s.outcome, s.wallet_topup_id, true);
      }

      const record = async (outcome: string, topupId: string | null) => {
        await db.query(
          `INSERT INTO app.funding_notices (notice_id, connector, method, reference,
             provider_reference, status, currency, amount_minor, simulation, outcome,
             wallet_topup_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            notice.notice_id,
            connectorName,
            notice.method,
            notice.reference,
            notice.provider_reference,
            notice.status,
            notice.currency,
            notice.amount_minor,
            connectorName === 'SIMULATED',
            outcome,
            topupId,
          ],
        );
        await this.audit.record(
          {
            actorUserId: null,
            action: `FUNDING_NOTICE_${outcome}`,
            objectType: 'wallet_topup',
            objectId: topupId,
            correlationId,
            details: { notice_id: notice.notice_id, simulation: connectorName === 'SIMULATED' },
          },
          db,
        );
        return noticeView(outcome, topupId, false);
      };

      const found = await db.query<{ id: string }>(
        'SELECT id FROM app.wallet_topups WHERE reference = $1',
        [notice.reference],
      );
      const t = found.rows[0] ? await this.row(db, found.rows[0].id, true) : undefined;
      if (!t) return record('UNMATCHED', null);
      if (
        t.status !== 'PENDING' ||
        t.connector !== connectorName ||
        t.method !== notice.method ||
        t.currency !== notice.currency ||
        t.total_minor !== notice.amount_minor ||
        (t.provider_reference !== null && t.provider_reference !== notice.provider_reference)
      ) {
        return record('MISMATCH', t.id);
      }
      if (notice.status === 'FAILED') {
        await db.query(
          `UPDATE app.wallet_topups SET status = 'FAILED', completed_at = now(),
             provider_reference = coalesce(provider_reference, $2)
           WHERE id = $1`,
          [t.id, notice.provider_reference],
        );
        return record('FAILED', t.id);
      }
      const account = (
        await db.query<{ legal_entity: string }>(
          'SELECT legal_entity FROM app.payment_accounts WHERE id = $1',
          [t.payment_account_id],
        )
      ).rows[0]!;
      const posted = await this.ledger.post(
        {
          reference: `wallet-topup:${t.id}`,
          legalEntity: account.legal_entity,
          currency: t.currency,
          businessDate: await businessDate(db),
          originOrderRef: t.id,
          lines: await this.postingLines(db, t, account.legal_entity),
        },
        db,
      );
      await db.query(
        `UPDATE app.wallet_topups SET status = 'SUCCEEDED', journal_transaction_id = $2,
           completed_at = now(), provider_reference = coalesce(provider_reference, $3)
         WHERE id = $1`,
        [t.id, posted.transactionId, notice.provider_reference],
      );
      return record('CREDITED', t.id);
    });
  }

  /**
   * The provider owes the platform the total the payer paid (SETTLEMENT_IN_PROGRESS, one account
   * per connector and method); it credits the customer (principal), the fee and the taxes.
   */
  private async postingLines(
    db: Queryable,
    t: TopupRow,
    legalEntity: string,
  ): Promise<PostingLine[]> {
    const receivable = await this.ledger.systemAccount(
      {
        legalEntity,
        currency: t.currency,
        family: 'SETTLEMENT_IN_PROGRESS',
        code: `SETTLEMENT_IN_PROGRESS:FUNDING:${t.connector}:${t.method}`,
      },
      db,
    );
    const lines: PostingLine[] = [
      {
        accountId: receivable,
        side: 'DEBIT',
        amountMinor: BigInt(t.total_minor),
        businessRef: 'PROVIDER_RECEIVABLE',
      },
      {
        accountId: t.customer_ledger_account_id,
        side: 'CREDIT',
        amountMinor: BigInt(t.principal_minor),
        businessRef: 'TOPUP_PRINCIPAL',
      },
    ];
    const fee = BigInt(t.fee_minor);
    if (fee > 0n) {
      const feeAccount = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: t.currency,
          family: 'FEE_REVENUE',
          code: `FEE_REVENUE:${operationTypeOf(t.method)}`,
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

  private async ownedAccount(
    db: Queryable,
    userId: string,
    accountId: string,
    lock = false,
  ): Promise<AccountRow & { ledger_account_id: string }> {
    const { rows } = await db.query<AccountRow>(
      `SELECT id, status, country, currency, legal_entity, ledger_account_id
         FROM app.payment_accounts WHERE id = $1 AND user_id = $2${lock ? ' FOR UPDATE' : ''}`,
      [accountId, userId],
    );
    const a = rows[0];
    if (!a) throw new ApiError('NOT_FOUND', 'Not found');
    if (a.status !== 'ACTIVE' || !a.ledger_account_id) {
      throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot be topped up');
    }
    return a as AccountRow & { ledger_account_id: string };
  }

  /** An account that still owes a chargeback does not top up by card again (ADR-0030). */
  private async refuseOwedChargeback(db: Queryable, accountId: string) {
    const { rows } = await db.query<{ blocked: boolean }>(
      'SELECT app.card_topup_blocked($1) AS blocked',
      [accountId],
    );
    if (rows[0]!.blocked) {
      throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot be topped up by card', {
        reason: 'CHARGEBACK_UNRECOVERED',
      });
    }
  }

  private async row(db: Queryable, id: string, lock = false): Promise<TopupRow | undefined> {
    const { rows } = await db.query<TopupRow>(
      `SELECT ${SELECT_TOPUP} WHERE t.id = $1${lock ? ' FOR UPDATE OF t' : ''}`,
      [id],
    );
    return rows[0];
  }

  /**
   * An acquirer's chargeback (verified by the caller). Every one is kept. Only a credited card
   * top-up, for its total, is charged back, once: the acquirer's receivable is reversed, the
   * principal is taken back from the customer's available balance as far as it goes (a customer
   * balance never goes negative), and the rest stays a receivable (CHARGEBACK_DUE) that only an
   * approved adjustment writes off. While the customer owes part of it, the account cannot top up
   * by card again.
   */
  async applyChargeback(cb: CardChargeback, connectorName: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('card-chargeback:' || $1, 0))",
        [cb.chargeback_id],
      );
      const seen = await db.query<{
        outcome: string;
        wallet_topup_id: string | null;
        recovered_minor: string | null;
        unrecovered_minor: string | null;
        outstanding_minor: string | null;
        fields: string;
      }>(
        `SELECT outcome, wallet_topup_id, recovered_minor::text, unrecovered_minor::text,
                outstanding_minor::text,
                jsonb_build_object('method', 'CARD', 'reference', reference,
                  'provider_reference', provider_reference, 'currency', currency,
                  'amount_minor', amount_minor::text, 'reason_code', reason_code)::text AS fields
           FROM app.card_chargebacks WHERE chargeback_id = $1`,
        [cb.chargeback_id],
      );
      if (seen.rows[0]) {
        const s = seen.rows[0];
        const fields: Record<string, unknown> = { ...cb };
        delete fields.chargeback_id;
        if (stableStringify(JSON.parse(s.fields)) !== stableStringify(fields)) {
          throw new ApiError('IDEMPOTENCY_CONFLICT', 'Another chargeback has this identifier');
        }
        return chargebackView(s, true);
      }

      const record = async (
        outcome: 'APPLIED' | 'UNMATCHED' | 'MISMATCH',
        topupId: string | null,
        applied?: {
          recovered: bigint;
          unrecovered: bigint;
          outstanding: bigint;
          transactionId: string;
        },
      ) => {
        const values = {
          outcome,
          wallet_topup_id: topupId,
          recovered_minor: applied?.recovered.toString() ?? null,
          unrecovered_minor: applied?.unrecovered.toString() ?? null,
          outstanding_minor: applied?.outstanding.toString() ?? null,
        };
        await db.query(
          `INSERT INTO app.card_chargebacks (chargeback_id, connector, reference,
             provider_reference, currency, amount_minor, reason_code, simulation, outcome,
             wallet_topup_id, recovered_minor, unrecovered_minor, outstanding_minor,
             journal_transaction_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
          [
            cb.chargeback_id,
            connectorName,
            cb.reference,
            cb.provider_reference,
            cb.currency,
            cb.amount_minor,
            cb.reason_code,
            connectorName === 'SIMULATED',
            outcome,
            topupId,
            values.recovered_minor,
            values.unrecovered_minor,
            values.outstanding_minor,
            applied?.transactionId ?? null,
          ],
        );
        await this.audit.record(
          {
            actorUserId: null,
            action: `CARD_CHARGEBACK_${outcome}`,
            objectType: 'wallet_topup',
            objectId: topupId,
            correlationId,
            details: {
              chargeback_id: cb.chargeback_id,
              reason_code: cb.reason_code,
              unrecovered_minor: values.unrecovered_minor,
              simulation: connectorName === 'SIMULATED',
            },
          },
          db,
        );
        return chargebackView(values, false);
      };

      const found = await db.query<{ id: string }>(
        'SELECT id FROM app.wallet_topups WHERE reference = $1',
        [cb.reference],
      );
      const t = found.rows[0] ? await this.row(db, found.rows[0].id, true) : undefined;
      if (!t) return record('UNMATCHED', null);
      if (
        t.method !== 'CARD' ||
        t.status !== 'SUCCEEDED' ||
        t.charged_back ||
        t.connector !== connectorName ||
        t.currency !== cb.currency ||
        t.total_minor !== cb.amount_minor ||
        t.provider_reference !== cb.provider_reference
      ) {
        return record('MISMATCH', t.id);
      }
      const account = (
        await db.query<{ legal_entity: string }>(
          'SELECT legal_entity FROM app.payment_accounts WHERE id = $1 FOR UPDATE',
          [t.payment_account_id],
        )
      ).rows[0]!;
      // What the customer can give back now, never more than the principal credited.
      const balance = await this.ledger.getBalance(t.customer_ledger_account_id, db);
      const principal = BigInt(t.principal_minor);
      const available = balance.availableMinor > 0n ? balance.availableMinor : 0n;
      const recovered = available < principal ? available : principal;
      const total = BigInt(t.total_minor);
      const outstanding = total - recovered;
      const receivable = await this.ledger.systemAccount(
        {
          legalEntity: account.legal_entity,
          currency: t.currency,
          family: 'SETTLEMENT_IN_PROGRESS',
          code: `SETTLEMENT_IN_PROGRESS:FUNDING:${t.connector}:${t.method}`,
        },
        db,
      );
      const lines: PostingLine[] = [
        {
          accountId: receivable,
          side: 'CREDIT',
          amountMinor: total,
          businessRef: 'CHARGEBACK_PROVIDER_RECEIVABLE',
        },
      ];
      if (recovered > 0n) {
        lines.push({
          accountId: t.customer_ledger_account_id,
          side: 'DEBIT',
          amountMinor: recovered,
          businessRef: 'CHARGEBACK_RECOVERED',
        });
      }
      // What could not be taken back stays a receivable, until it is recovered or written off
      // as a loss by an approved two-person adjustment (losses never move otherwise).
      if (outstanding > 0n) {
        const due = await this.ledger.systemAccount(
          {
            legalEntity: account.legal_entity,
            currency: t.currency,
            family: 'SETTLEMENT_IN_PROGRESS',
            code: `SETTLEMENT_IN_PROGRESS:CHARGEBACK_DUE:${t.connector}`,
          },
          db,
        );
        lines.push({
          accountId: due,
          side: 'DEBIT',
          amountMinor: outstanding,
          businessRef: 'CHARGEBACK_OUTSTANDING',
        });
      }
      const posted = await this.ledger.post(
        {
          reference: `card-chargeback:${t.id}`,
          legalEntity: account.legal_entity,
          currency: t.currency,
          businessDate: await businessDate(db),
          originOrderRef: t.id,
          lines,
        },
        db,
      );
      return record('APPLIED', t.id, {
        recovered,
        unrecovered: principal - recovered,
        outstanding,
        transactionId: posted.transactionId,
      });
    });
  }
}

const SELECT_TOPUP = `t.*, EXISTS (SELECT 1 FROM app.card_chargebacks c
                                  WHERE c.wallet_topup_id = t.id AND c.outcome = 'APPLIED')
                        AS charged_back
   FROM app.wallet_topups t`;

function view(r: TopupRow) {
  return {
    wallet_topup_id: r.id,
    reference: r.reference,
    payment_account_id: r.payment_account_id,
    method: r.method,
    status: r.status,
    currency: r.currency,
    /** What reaches the account. */
    principal_minor: r.principal_minor,
    fee_minor: r.fee_minor,
    taxes: taxesView(r.taxes),
    tax_total_minor: r.tax_total_minor,
    /** What the payer pays on the provider's side. */
    total_minor: r.total_minor,
    payer_phone: r.payer_phone === null ? null : maskPhone(r.payer_phone),
    provider_reference: r.provider_reference,
    /** The acquirer's page where the payer enters the card, while the card top-up waits. */
    hosted_page_url: r.status === 'PENDING' ? r.hosted_page_url : null,
    /** A credited card top-up later taken back by the cardholder's bank. */
    charged_back: r.charged_back,
    /** The account is credited only on the provider's confirmation, never on the app's return. */
    credited: r.status === 'SUCCEEDED',
    quote_expires_at: r.quote_expires_at.toISOString(),
    started_at: r.started_at?.toISOString() ?? null,
    completed_at: r.completed_at?.toISOString() ?? null,
    created_at: r.created_at.toISOString(),
    simulation: r.simulation || r.placeholder_pricing,
  };
}

/** +237 6•• ••• •12: enough for the payer to recognize the number, never the whole of it. */
export function maskPhone(phone: string): string {
  const visible = 4;
  const tail = phone.slice(-2);
  return `${phone.slice(0, visible)}${'•'.repeat(Math.max(phone.length - visible - 2, 0))}${tail}`;
}

function noticeView(outcome: string, topupId: string | null, replayed: boolean) {
  return { outcome, wallet_topup_id: topupId, replayed, simulation: true };
}

function chargebackView(
  c: {
    outcome: string;
    wallet_topup_id: string | null;
    recovered_minor: string | null;
    unrecovered_minor: string | null;
    outstanding_minor: string | null;
  },
  replayed: boolean,
) {
  return {
    outcome: c.outcome,
    wallet_topup_id: c.wallet_topup_id,
    recovered_minor: c.recovered_minor,
    unrecovered_minor: c.unrecovered_minor,
    outstanding_minor: c.outstanding_minor,
    replayed,
    simulation: true,
  };
}

function limitExceeded(limit: string, max: bigint): ApiError {
  return new ApiError('LIMIT_EXCEEDED', 'This top-up exceeds a limit of your account', {
    limit,
    max_minor: max.toString(),
  });
}

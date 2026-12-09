import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { PG_POOL } from '../tokens.js';
import { maskName } from '../funding/inbound.service.js';
import { maskPhone } from '../funding/topups.service.js';
import { displayName, maskAccountNumber } from './beneficiaries.service.js';
import { limitsFor } from './payments.policy.js';
import type { OrderStatus } from './views.js';

/** What the customer sees: an order still being checked is never shown as failed (spec ch. 3). */
export type ActivityState = 'COMPLETED' | 'PENDING' | 'FAILED' | 'CANCELLED';

const STATES: Record<ActivityState, OrderStatus[]> = {
  COMPLETED: ['COMPLETED'],
  PENDING: ['AWAITING_REVIEW', 'AUTHORIZED', 'PROCESSING'],
  FAILED: ['FAILED'],
  CANCELLED: ['CANCELLED', 'EXPIRED'],
};

function stateOf(status: OrderStatus): ActivityState {
  for (const [state, statuses] of Object.entries(STATES) as Array<[ActivityState, OrderStatus[]]>) {
    if (statuses.includes(status)) return state;
  }
  throw new Error(`unexpected status ${status}`);
}

export interface ActivityFilter {
  direction?: 'IN' | 'OUT' | undefined;
  state?: ActivityState | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  cursor?: string | undefined;
  limit: number;
}

interface ActivityRow {
  direction: 'IN' | 'OUT';
  kind:
    | 'PAYMENT'
    | 'REFUND'
    | 'CASH_DEPOSIT'
    | 'CASH_WITHDRAWAL'
    | 'SALARY'
    | 'TOPUP'
    | 'INBOUND_TRANSFER'
    | 'CARD_CHARGEBACK';
  period: string | null;
  order_id: string;
  status: OrderStatus;
  status_reason: string | null;
  currency: string;
  amount_minor: string;
  principal_minor: string;
  fee_minor: string | null;
  tax_total_minor: string | null;
  cp_name: string | null;
  cp_masked: string | null;
  cp_given: string | null;
  cp_family: string | null;
  cp_number: string | null;
  placeholder_pricing: boolean;
  extra: Record<string, string> | null;
  ts: Date;
  ts_us: string;
}

/**
 * Account activity for the holder (spec ch. 3 "Historique"): payments sent (from authorization on,
 * drafts that were never confirmed are left out) and payments received. The payee sees the
 * payer's verified short name and masked number, never the payer's order, fees or taxes.
 */
@Injectable()
export class ActivityService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async activity(userId: string, accountId: string, f: ActivityFilter) {
    await this.owned(userId, accountId);
    await this.pool.query('SELECT app.expire_review_orders($1)', [userId]);
    const after = f.cursor ? decodeCursor(f.cursor) : undefined;
    const statuses = f.state ? STATES[f.state] : null;
    const { rows } = await this.pool.query<ActivityRow>(
      `SELECT * FROM (
         SELECT 'OUT' AS direction, 'PAYMENT' AS kind, o.id AS order_id, o.status, o.status_reason, o.currency,
                o.total_debit_minor::text AS amount_minor, o.principal_minor::text AS principal_minor,
                o.fee_minor::text AS fee_minor, o.tax_total_minor::text AS tax_total_minor,
                l.display_name AS cp_name, l.masked_number AS cp_masked,
                NULL::text AS cp_given, NULL::text AS cp_family, NULL::text AS cp_number,
                q.placeholder_pricing, coalesce(o.completed_at, o.created_at) AS ts, NULL::text AS period,
                NULL::jsonb AS extra
           FROM app.payment_orders o
           JOIN app.payment_quotes q ON q.id = o.quote_id
           JOIN app.beneficiary_lookups l ON l.id = q.beneficiary_lookup_id
          WHERE o.payer_account_id = $1
            AND (o.status IN ('AWAITING_REVIEW', 'AUTHORIZED', 'PROCESSING', 'COMPLETED', 'FAILED')
                 OR (o.status IN ('CANCELLED', 'EXPIRED') AND o.hold_id IS NOT NULL))
         UNION ALL
         SELECT 'IN', 'PAYMENT', o.id, o.status, NULL, o.currency,
                q.recipient_credit_minor::text, o.principal_minor::text, NULL, NULL,
                NULL, NULL, pp.given_name, pp.family_name, pa.account_number,
                q.placeholder_pricing, o.completed_at, NULL, NULL
           FROM app.payment_orders o
           JOIN app.payment_quotes q ON q.id = o.quote_id
           JOIN app.payment_accounts pa ON pa.id = o.payer_account_id
           JOIN app.person_profiles pp ON pp.user_id = pa.user_id
          WHERE o.payee_account_id = $1 AND o.status = 'COMPLETED'
         UNION ALL
         -- A refund received: the business that refunded, its masked number, the principal only.
         SELECT 'IN', 'REFUND', r.id, r.status, NULL, r.currency,
                r.principal_minor::text, r.principal_minor::text, NULL, NULL,
                coalesce(org.trade_name, org.legal_name), org_pa.account_number, NULL, NULL, NULL,
                q.placeholder_pricing, r.completed_at, NULL, NULL
           FROM app.refund_orders r
           JOIN app.refund_quotes q ON q.id = r.refund_quote_id
           JOIN app.organizations org ON org.id = r.organization_id
           JOIN app.payment_accounts org_pa ON org_pa.id = r.payer_account_id
          WHERE r.payee_account_id = $1 AND r.status = 'COMPLETED'
         UNION ALL
         -- Cash deposited at an agent: the agent and its point, the amount credited.
         SELECT 'IN', 'CASH_DEPOSIT', c.id, c.status, NULL, c.currency,
                c.principal_minor::text, c.principal_minor::text, NULL, NULL,
                coalesce(org.trade_name, org.legal_name) || ' — ' || l.name, org_pa.account_number,
                NULL, NULL, NULL, q.placeholder_pricing, c.completed_at, NULL, NULL
           FROM app.cash_operations c
           JOIN app.cash_deposit_quotes q ON q.id = c.deposit_quote_id
           JOIN app.organizations org ON org.id = c.organization_id
           JOIN app.payment_accounts org_pa ON org_pa.organization_id = c.organization_id
           JOIN app.merchant_locations l ON l.id = c.location_id
          WHERE c.customer_account_id = $1 AND c.kind = 'DEPOSIT' AND c.status = 'COMPLETED'
         UNION ALL
         -- Cash withdrawn at an agent, once handed over: the total debited, fee and taxes included.
         SELECT 'OUT', 'CASH_WITHDRAWAL', c.id, c.status, NULL, c.currency,
                c.total_debit_minor::text, c.principal_minor::text, c.fee_minor::text,
                c.tax_total_minor::text,
                coalesce(org.trade_name, org.legal_name) || ' — ' || l.name, org_pa.account_number,
                NULL, NULL, NULL, q.placeholder_pricing, c.completed_at, NULL, NULL
           FROM app.cash_operations c
           JOIN app.cash_withdrawal_quotes q ON q.id = c.withdrawal_quote_id
           JOIN app.organizations org ON org.id = c.organization_id
           JOIN app.payment_accounts org_pa ON org_pa.organization_id = c.organization_id
           JOIN app.merchant_locations l ON l.id = c.location_id
          WHERE c.customer_account_id = $1 AND c.kind = 'WITHDRAWAL' AND c.status = 'COMPLETED'
         UNION ALL
         -- A salary received (ADR-0011): the employer, its masked number, the period and the net
         -- only. The employee never sees the batch, the other lines or the employer's fees.
         SELECT 'IN', 'SALARY', i.id, 'COMPLETED', NULL, i.currency,
                i.net_minor::text, i.net_minor::text, NULL, NULL,
                coalesce(org.trade_name, org.legal_name), org_pa.account_number, NULL, NULL, NULL,
                i.placeholder_pricing, i.paid_at, i.period, NULL
           FROM app.payroll_items i
           JOIN app.organizations org ON org.id = i.organization_id
           JOIN app.payment_accounts org_pa ON org_pa.id = i.payer_account_id
          WHERE i.payee_account_id = $1 AND i.status = 'PAID'
         UNION ALL
         -- A top-up credited (ADR-0029, ADR-0030): the method and the masked paying number.
         SELECT 'IN', 'TOPUP', t.id, 'COMPLETED', NULL, t.currency,
                t.principal_minor::text, t.principal_minor::text, NULL, NULL,
                t.method, t.payer_phone, NULL, NULL, NULL,
                t.placeholder_pricing, t.completed_at, NULL, NULL
           FROM app.wallet_topups t
          WHERE t.payment_account_id = $1 AND t.status = 'SUCCEEDED'
         UNION ALL
         -- Money received from abroad (ADR-0031): the sender's masked name and both currencies.
         SELECT 'IN', 'INBOUND_TRANSFER', x.id, 'COMPLETED', NULL, x.currency,
                x.principal_minor::text, x.principal_minor::text, NULL, NULL,
                x.sender_name, NULL, NULL, NULL, NULL,
                x.placeholder_pricing, x.credited_at, NULL,
                jsonb_build_object('source_currency', x.source_currency,
                                   'source_amount_minor', x.source_amount_minor::text,
                                   'fx_rate', x.fx_rate, 'sender_country', x.sender_country)
           FROM app.inbound_transfers x
          WHERE x.payment_account_id = $1 AND x.status = 'CREDITED'
         UNION ALL
         -- A card top-up taken back by the cardholder's bank (ADR-0030): what was recovered.
         SELECT 'OUT', 'CARD_CHARGEBACK', c.id, 'COMPLETED', NULL, t.currency,
                c.recovered_minor::text, c.recovered_minor::text, NULL, NULL,
                'CARD', NULL, NULL, NULL, NULL,
                t.placeholder_pricing, c.received_at, NULL,
                jsonb_build_object('wallet_topup_id', t.id)
           FROM app.card_chargebacks c
           JOIN app.wallet_topups t ON t.id = c.wallet_topup_id
          WHERE t.payment_account_id = $1 AND c.outcome = 'APPLIED' AND c.recovered_minor > 0
       ) a
       CROSS JOIN LATERAL (SELECT (extract(epoch FROM a.ts) * 1000000)::bigint::text AS ts_us) t
       WHERE ($2::text IS NULL OR a.direction = $2)
         AND ($3::text[] IS NULL OR a.status = ANY ($3))
         AND ($4::timestamptz IS NULL OR a.ts >= $4)
         AND ($5::timestamptz IS NULL OR a.ts < $5)
         AND ($6::bigint IS NULL
              OR (a.ts, a.order_id) < (timestamptz 'epoch' + $6::bigint * interval '1 microsecond', $7::uuid))
       ORDER BY a.ts DESC, a.order_id DESC
       LIMIT $8`,
      [
        accountId,
        f.direction ?? null,
        statuses,
        f.from ?? null,
        f.to ?? null,
        after?.tsUs ?? null,
        after?.id ?? null,
        f.limit + 1,
      ],
    );
    const page = rows.slice(0, f.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(itemView),
      next_cursor:
        rows.length > f.limit && last
          ? Buffer.from(JSON.stringify({ t: last.ts_us, i: last.order_id })).toString('base64url')
          : null,
    };
  }

  /** Placeholder limits (DEC-07) and what this account already used today and this month. */
  async limits(userId: string, accountId: string) {
    const account = await this.owned(userId, accountId);
    const policy = limitsFor(account.country, account.currency);
    if (!policy) {
      throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
        component: 'LIMITS',
      });
    }
    const { rows } = await this.pool.query<{
      day_start: string;
      month_start: string;
      time_zone: string;
      day_used: string;
      month_used: string;
    }>(
      `WITH p AS (SELECT (now() AT TIME ZONE tz.name)::date AS day_start,
                         date_trunc('month', now() AT TIME ZONE tz.name)::date AS month_start,
                         tz.name AS time_zone
                    FROM (SELECT app.account_time_zone($1) AS name) tz)
       SELECT p.day_start::text, p.month_start::text, p.time_zone,
              coalesce((SELECT used_minor FROM app.limit_counters
                         WHERE payment_account_id = $1 AND period_kind = 'DAY' AND period_start = p.day_start), 0)::text AS day_used,
              coalesce((SELECT used_minor FROM app.limit_counters
                         WHERE payment_account_id = $1 AND period_kind = 'MONTH' AND period_start = p.month_start), 0)::text AS month_used
         FROM p`,
      [accountId],
    );
    const r = rows[0]!;
    const period = (start: string, max: bigint, used: string) => {
      const u = BigInt(used);
      return {
        period_start: start,
        max_minor: max.toString(),
        used_minor: u.toString(),
        remaining_minor: (max > u ? max - u : 0n).toString(),
      };
    };
    return {
      account_id: account.id,
      currency: account.currency,
      time_zone: r.time_zone,
      per_operation_max_minor: policy.perOperationMinor.toString(),
      daily: period(r.day_start, policy.dailyMinor, r.day_used),
      monthly: period(r.month_start, policy.monthlyMinor, r.month_used),
      /** Limits are not decided yet (DEC-07): these values are placeholders. */
      placeholder: true,
    };
  }

  private async owned(userId: string, accountId: string) {
    const { rows } = await this.pool.query<{ id: string; country: string; currency: string }>(
      'SELECT id, country, currency FROM app.payment_accounts WHERE id = $1 AND user_id = $2',
      [accountId, userId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }
}

function counterpartyOf(r: ActivityRow) {
  const incoming = r.direction === 'IN';
  const cash = r.kind === 'CASH_DEPOSIT' || r.kind === 'CASH_WITHDRAWAL';
  switch (r.kind) {
    // The method (MTN_MOMO, ORANGE_MONEY, CARD), translated by the app; no account number.
    case 'TOPUP':
    case 'CARD_CHARGEBACK':
      return {
        display_name: r.cp_name!,
        account_number_masked: r.cp_masked ? maskPhone(r.cp_masked) : null,
      };
    case 'INBOUND_TRANSFER':
      return { display_name: maskName(r.cp_name!), account_number_masked: null };
    default:
      return r.kind === 'REFUND' || r.kind === 'SALARY' || cash
        ? { display_name: r.cp_name, account_number_masked: maskAccountNumber(r.cp_masked!) }
        : incoming
          ? {
              display_name: displayName(r.cp_given!, r.cp_family!),
              account_number_masked: maskAccountNumber(r.cp_number!),
            }
          : { display_name: r.cp_name, account_number_masked: r.cp_masked };
  }
}

function itemView(r: ActivityRow) {
  const incoming = r.direction === 'IN';
  const cash = r.kind === 'CASH_DEPOSIT' || r.kind === 'CASH_WITHDRAWAL';
  return {
    activity_id: `${r.direction.toLowerCase()}:${r.order_id}`,
    direction: r.direction,
    kind: r.kind,
    state: stateOf(r.status),
    status_reason: incoming ? null : r.status_reason,
    // Only the payer can open the order and its receipt; a deposit's receipt is the customer's.
    order_id: incoming || cash ? null : r.order_id,
    ...(cash ? { cash_operation_id: r.order_id } : {}),
    currency: r.currency,
    /** OUT: total debited (principal + fee + taxes). IN: amount credited. */
    amount_minor: r.amount_minor,
    principal_minor: r.principal_minor,
    fee_minor: r.fee_minor,
    tax_total_minor: r.tax_total_minor,
    counterparty: counterpartyOf(r),
    occurred_at: r.ts.toISOString(),
    ...(r.kind === 'SALARY' ? { salary_period: r.period } : {}),
    ...(r.kind === 'TOPUP' ? { wallet_topup_id: r.order_id } : {}),
    ...(r.kind === 'CARD_CHARGEBACK' ? { wallet_topup_id: r.extra!.wallet_topup_id } : {}),
    ...(r.kind === 'INBOUND_TRANSFER'
      ? {
          inbound_transfer_id: r.order_id,
          inbound: {
            source_currency: r.extra!.source_currency!,
            source_amount_minor: r.extra!.source_amount_minor!,
            fx_rate: r.extra!.fx_rate!,
            sender_country: r.extra!.sender_country!,
          },
        }
      : {}),
    simulation: r.placeholder_pricing,
  };
}

function decodeCursor(cursor: string): { tsUs: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      t?: unknown;
      i?: unknown;
    };
    if (
      typeof v.t === 'string' &&
      /^\d{1,19}$/.test(v.t) &&
      typeof v.i === 'string' &&
      /^[0-9a-f-]{36}$/.test(v.i)
    ) {
      return { tsUs: v.t, id: v.i };
    }
  } catch {
    // fall through
  }
  throw new ApiError('VALIDATION_FAILED', 'Invalid cursor', { fields: ['cursor'] });
}

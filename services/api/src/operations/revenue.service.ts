import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../common/audit.service.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import type { StaffRole } from './staff.js';

const READERS: readonly StaffRole[] = ['FINANCE', 'AUDITOR'];
/** The longest period one report covers (a year and a day, for a leap year). */
export const REVENUE_MAX_DAYS = 366;

interface LedgerLine {
  currency: string;
  family: string;
  code: string;
  net: string;
  /** Movements in the account's normal direction (for TAX_PAYABLE: collected). */
  grew: string;
}

interface VolumeLine {
  currency: string;
  kind: string;
  count: string;
  amount: string;
}

/**
 * The revenue view (spec ch. 23 "Tableau de bord financier", TC-E09; ADR-0017).
 *
 * Everything comes from the ledger for one period of business dates, per currency. Revenue is the
 * FEE_REVENUE family only. Customer, business, agent and group funds are liabilities, and taxes
 * collected are TAX_PAYABLE: both are shown apart and never added to revenue. Agent commissions
 * and losses are subtracted to give the net. Variable costs (partners, hosting) are not in the
 * ledger yet, so the report says so instead of guessing.
 */
@Injectable()
export class RevenueService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  async report(userId: string, from: string, to: string, correlationId: string | null) {
    await this.requireRole(userId);
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
    if (!(days >= 1 && days <= REVENUE_MAX_DAYS)) {
      throw new ApiError('VALIDATION_FAILED', 'Choose a period of 1 to 366 days', {
        fields: ['from', 'to'],
      });
    }
    // Net movement of each account of the families that matter, in its normal direction.
    const ledger = await this.pool.query<LedgerLine>(
      `SELECT a.currency, a.family::text AS family, a.code,
              sum(CASE WHEN e.side = a.normal_side THEN e.amount_minor ELSE -e.amount_minor END)::text AS net,
              sum(CASE WHEN e.side = a.normal_side THEN e.amount_minor ELSE 0 END)::text AS grew
         FROM ledger.journal_entries e
         JOIN ledger.journal_transactions t ON t.id = e.transaction_id
         JOIN ledger.ledger_accounts a ON a.id = e.account_id
        WHERE t.business_date BETWEEN $1::date AND $2::date
          AND a.family IN ('FEE_REVENUE', 'AGENT_COMMISSION_EXPENSE', 'LOSSES_AND_RETURNS', 'TAX_PAYABLE')
        GROUP BY a.currency, a.family, a.code
        ORDER BY a.currency, a.family, a.code`,
      [from, to],
    );
    // What the customers' money amounts to at the end of the period (liabilities, never revenue).
    const funds = await this.pool.query<{ currency: string; family: string; balance: string }>(
      `SELECT a.currency, a.family::text AS family,
              sum(CASE WHEN e.side = a.normal_side THEN e.amount_minor ELSE -e.amount_minor END)::text AS balance
         FROM ledger.journal_entries e
         JOIN ledger.journal_transactions t ON t.id = e.transaction_id
         JOIN ledger.ledger_accounts a ON a.id = e.account_id
        WHERE t.business_date <= $1::date
          AND a.family IN ('CUSTOMER_LIABILITY', 'BUSINESS_LIABILITY', 'AGENT_LIABILITY', 'GROUP_FUNDS')
        GROUP BY a.currency, a.family`,
      [to],
    );
    // Volumes by type of operation completed in the period (Douala dates), principal only.
    const volumes = await this.pool.query<VolumeLine>(
      `WITH done AS (
         SELECT currency, operation_type AS kind, principal_minor AS amount, completed_at AS at
           FROM app.payment_orders WHERE status = 'COMPLETED'
         UNION ALL
         SELECT currency, 'REFUND', principal_minor, completed_at
           FROM app.refund_orders WHERE status = 'COMPLETED'
         UNION ALL
         SELECT currency, 'CASH_' || kind, principal_minor, completed_at
           FROM app.cash_operations WHERE status = 'COMPLETED'
         UNION ALL
         SELECT currency, 'SALARY', net_minor, paid_at
           FROM app.payroll_items WHERE status = 'PAID'
       )
       SELECT currency, kind, count(*)::text AS count, sum(amount)::text AS amount
         FROM done
        WHERE (at AT TIME ZONE app.accounting_time_zone())::date BETWEEN $1::date AND $2::date
        GROUP BY currency, kind
        ORDER BY currency, kind`,
      [from, to],
    );

    const currencies = [
      ...new Set([
        ...ledger.rows.map((r) => r.currency),
        ...volumes.rows.map((r) => r.currency),
        ...funds.rows.map((r) => r.currency),
      ]),
    ].sort();
    const report = currencies.map((currency) => {
      const lines = ledger.rows.filter((r) => r.currency === currency);
      const sum = (family: string, field: 'net' | 'grew' = 'net') =>
        lines.filter((r) => r.family === family).reduce((n, r) => n + BigInt(r[field]), 0n);
      const by = (family: string) =>
        lines
          .filter((r) => r.family === family)
          .map((r) => ({ code: r.code.slice(family.length + 1) || r.code, amount_minor: r.net }));
      const gross = sum('FEE_REVENUE');
      const commissions = sum('AGENT_COMMISSION_EXPENSE');
      const losses = sum('LOSSES_AND_RETURNS');
      const fund = (family: string) =>
        funds.rows.find((r) => r.currency === currency && r.family === family)?.balance ?? '0';
      return {
        currency,
        volumes: volumes.rows
          .filter((r) => r.currency === currency)
          .map((r) => ({ kind: r.kind, count: Number(r.count), amount_minor: r.amount })),
        gross_revenue_minor: gross.toString(),
        revenue_by_source: by('FEE_REVENUE'),
        agent_commissions_minor: commissions.toString(),
        losses_minor: losses.toString(),
        variable_costs: 'NOT_TRACKED' as const,
        net_revenue_minor: (gross - commissions - losses).toString(),
        // Not revenue: owed to tax authorities, and owed to customers.
        taxes_collected_minor: sum('TAX_PAYABLE', 'grew').toString(),
        taxes_remitted_minor: (sum('TAX_PAYABLE', 'grew') - sum('TAX_PAYABLE')).toString(),
        taxes_by_code: by('TAX_PAYABLE'),
        customer_funds_minor: {
          customers: fund('CUSTOMER_LIABILITY'),
          businesses: fund('BUSINESS_LIABILITY'),
          agents: fund('AGENT_LIABILITY'),
          groups: fund('GROUP_FUNDS'),
        },
      };
    });
    await this.audit.record({
      actorUserId: userId,
      action: 'OPS_REVENUE_VIEWED',
      objectType: 'revenue_report',
      objectId: `${from}..${to}`,
      correlationId,
    });
    return {
      from,
      to,
      currencies: report,
      // Every fee rule is a placeholder outside production (ADR-0003): so is this revenue.
      simulation: this.config.appEnv !== 'production',
    };
  }

  private async requireRole(userId: string) {
    const { rows } = await this.pool.query<{ role: StaffRole }>(
      `SELECT g.role FROM app.staff_role_grants g JOIN app.staff_members m ON m.user_id = g.staff_user_id
        WHERE g.staff_user_id = $1 AND g.revoked_at IS NULL AND m.status = 'ACTIVE'`,
      [userId],
    );
    if (!rows.some((r) => READERS.includes(r.role))) {
      throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    }
  }
}

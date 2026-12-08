import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../common/audit.service.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import type { StaffRole } from './staff.js';

/** Management, finance, fraud and compliance read the dashboard; auditors too. */
const READERS: readonly StaffRole[] = ['FINANCE', 'FRAUD', 'COMPLIANCE', 'AUDITOR'];
export const DASHBOARD_MAX_DAYS = 366;
/** Age buckets of what is still uncertain, in hours: under 1, 1 to 24, over 24. */
const AGE_BUCKETS_SQL = `CASE WHEN age < interval '1 hour' THEN 'UNDER_1H'
                              WHEN age < interval '24 hours' THEN 'UNDER_24H'
                              ELSE 'OVER_24H' END`;

type Row = Record<string, string | null>;

const n = (v: string | null | undefined) => Number(v ?? 0);
const rate = (part: number, whole: number) =>
  whole > 0 ? Math.round((part * 10_000) / whole) : null;
const buckets = (rows: Row[], key = 'bucket') => ({
  under_1h: n(rows.find((r) => r[key] === 'UNDER_1H')?.['count']),
  under_24h: n(rows.find((r) => r[key] === 'UNDER_24H')?.['count']),
  over_24h: n(rows.find((r) => r[key] === 'OVER_24H')?.['count']),
});

/**
 * The business and security dashboard (spec ch. 24, ADR-0025). Counts, rates and durations only:
 * no name, account number, phone, email or amount of one person ever leaves this service. Money
 * figures (volumes, revenue, commissions, losses, taxes) stay in the revenue view (ADR-0017).
 * Periods are business dates in the accounting time zone (app.platform_settings, ADR-0026).
 */
@Injectable()
export class DashboardService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  async report(userId: string, from: string, to: string, correlationId: string | null) {
    await this.requireRole(userId);
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
    if (!(days >= 1 && days <= DASHBOARD_MAX_DAYS)) {
      throw new ApiError('VALIDATION_FAILED', 'Choose a period of 1 to 366 days', {
        fields: ['from', 'to'],
      });
    }
    // [start, end) in time, and the period just before, of the same length.
    const withPrevious = [from, to, days];
    const home = (
      await this.pool.query<{ currency: string }>(
        `SELECT c.currency FROM app.platform_settings s JOIN app.countries c ON c.code = s.home_country`,
      )
    ).rows[0]!.currency;
    const period = [from, to];
    const P = `($1::date::timestamp AT TIME ZONE app.accounting_time_zone())`;
    const E = `(($2::date + 1)::timestamp AT TIME ZONE app.accounting_time_zone())`;
    const PREV = `(($1::date - $3::int)::timestamp AT TIME ZONE app.accounting_time_zone())`;

    const [people, payments, timing, merchants, agents, uncertain, reconciliation, risk, reviews] =
      await Promise.all([
        // People: accounts created are not people, and people are not active users (spec ch. 24).
        this.pool.query<Row>(
          `WITH debits AS (
             SELECT pa.user_id, o.completed_at
               FROM app.payment_orders o JOIN app.payment_accounts pa ON pa.id = o.payer_account_id
              WHERE o.status = 'COMPLETED' AND pa.organization_id IS NULL
                AND o.completed_at >= ${PREV} AND o.completed_at < ${E}
             UNION ALL
             SELECT pa.user_id, c.completed_at
               FROM app.cash_operations c JOIN app.payment_accounts pa ON pa.id = c.customer_account_id
              WHERE c.kind = 'WITHDRAWAL' AND c.status = 'COMPLETED'
                AND c.completed_at >= ${PREV} AND c.completed_at < ${E}),
           now_active AS (SELECT user_id, count(*) AS debits FROM debits
                           WHERE completed_at >= ${P} GROUP BY user_id),
           before_active AS (SELECT DISTINCT user_id FROM debits WHERE completed_at < ${P})
           SELECT
             (SELECT count(*) FROM app.users WHERE kind = 'PERSON'
                 AND created_at >= ${P} AND created_at < ${E})::text AS persons_created,
             (SELECT count(*) FROM app.payment_accounts WHERE organization_id IS NULL
                 AND created_at >= ${P} AND created_at < ${E})::text AS accounts_created,
             (SELECT count(*) FROM app.payment_accounts WHERE organization_id IS NULL
                 AND kyc_status = 'VERIFIED' AND created_at < ${E})::text AS verified_accounts,
             (SELECT count(*) FROM now_active)::text AS active_users,
             (SELECT count(*) FROM now_active WHERE debits >= 2)::text AS repeat_users,
             (SELECT count(*) FROM before_active)::text AS active_before,
             (SELECT count(*) FROM before_active b JOIN now_active a USING (user_id))::text AS retained`,
          withPrevious,
        ),
        // Orders created in the period, by type and by final status.
        this.pool.query<Row>(
          `SELECT operation_type AS kind, status, count(*)::text AS count
             FROM app.payment_orders WHERE created_at >= ${P} AND created_at < ${E}
            GROUP BY 1, 2 ORDER BY 1, 2`,
          period,
        ),
        // Execution time, from authorization to completion, in seconds.
        this.pool.query<Row>(
          `SELECT operation_type AS kind, count(*)::text AS count,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM completed_at - authorized_at))::text AS p50,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM completed_at - authorized_at))::text AS p95
             FROM app.payment_orders
            WHERE status = 'COMPLETED' AND authorized_at IS NOT NULL
              AND completed_at >= ${P} AND completed_at < ${E}
            GROUP BY 1 ORDER BY 1`,
          period,
        ),
        // Merchants that actually collect: a completed payment received in the period.
        this.pool.query<Row>(
          `SELECT count(DISTINCT pa.organization_id)::text AS collecting
             FROM app.payment_orders o JOIN app.payment_accounts pa ON pa.id = o.payee_account_id
            WHERE o.status = 'COMPLETED' AND pa.organization_id IS NOT NULL
              AND o.operation_type IN ('MERCHANT_PAYMENT', 'BILL_PAYMENT')
              AND o.completed_at >= ${P} AND o.completed_at < ${E}`,
          period,
        ),
        // Agent network: activity, cash availability and quality of service.
        this.pool.query<Row>(
          `SELECT
             (SELECT count(*) FROM app.agent_points WHERE status = 'ACTIVE')::text AS points_active,
             (SELECT count(DISTINCT location_id) FROM app.cash_operations
               WHERE status = 'COMPLETED' AND completed_at >= ${P} AND completed_at < ${E})::text AS points_serving,
             (SELECT count(*) FROM app.agent_tills WHERE status = 'OPEN')::text AS tills_open,
             (SELECT count(*) FROM app.cash_operations WHERE kind = 'DEPOSIT' AND status = 'COMPLETED'
                 AND completed_at >= ${P} AND completed_at < ${E})::text AS deposits,
             (SELECT count(*) FROM app.cash_operations WHERE kind = 'WITHDRAWAL' AND status = 'COMPLETED'
                 AND completed_at >= ${P} AND completed_at < ${E})::text AS withdrawals_completed,
             (SELECT count(*) FROM app.cash_operations WHERE kind = 'WITHDRAWAL'
                 AND status IN ('EXPIRED', 'CANCELLED')
                 AND updated_at >= ${P} AND updated_at < ${E})::text AS withdrawals_not_served,
             (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM completed_at - accepted_at))
                FROM app.cash_operations WHERE kind = 'WITHDRAWAL' AND status = 'COMPLETED'
                 AND completed_at >= ${P} AND completed_at < ${E})::text AS delivery_p50`,
          period,
        ),
        // What is still uncertain now, by age.
        this.pool.query<Row>(
          `WITH open AS (
             SELECT 'PAYMENT' AS kind, now() - updated_at AS age FROM app.payment_orders
              WHERE status IN ('AWAITING_REVIEW', 'AUTHORIZED', 'PROCESSING')
             UNION ALL
             SELECT 'CASH_WITHDRAWAL', now() - updated_at FROM app.cash_operations
              WHERE kind = 'WITHDRAWAL'
                AND status IN ('DELIVERY_IN_PROGRESS', 'DELIVERY_DECLARED', 'DISPUTED'))
           SELECT kind, ${AGE_BUCKETS_SQL} AS bucket, count(*)::text AS count
             FROM open GROUP BY 1, 2`,
        ),
        this.pool.query<Row>(
          `SELECT CASE WHEN due_at < now() THEN 'OVERDUE' ELSE 'ON_TIME' END AS due, count(*)::text AS count
             FROM app.reconciliation_items WHERE status <> 'RESOLVED' GROUP BY 1`,
        ),
        // Risk decisions taken in the period.
        this.pool.query<Row>(
          `SELECT outcome, count(*)::text AS count FROM app.risk_decisions
            WHERE at >= ${P} AND at < ${E} GROUP BY 1`,
          period,
        ),
        // Reviews decided in the period: a held payment then let through may be a false positive.
        this.pool.query<Row>(
          `SELECT decision, count(*)::text AS count FROM app.ops_reviews
            WHERE case_type = 'RISK_REVIEW' AND decision IN ('CAPTURE', 'RELEASE')
              AND at >= ${P} AND at < ${E} GROUP BY 1`,
          period,
        ),
      ]);
    const [pins, recoveries, disputes, disputesByPoint, circuits, replays, cash] =
      await Promise.all([
        this.pool.query<Row>(
          `SELECT count(*) FILTER (WHERE locked_until > now() AND NOT blocked)::text AS locked,
                count(*) FILTER (WHERE blocked)::text AS blocked
           FROM app.pin_verifiers`,
        ),
        this.pool.query<Row>(
          `SELECT method, status, count(*)::text AS count FROM app.recovery_cases
          WHERE created_at >= ${P} AND created_at < ${E} GROUP BY 1, 2 ORDER BY 1, 2`,
          period,
        ),
        this.pool.query<Row>(
          `SELECT category, count(*)::text AS opened,
                count(*) FILTER (WHERE status IN ('OPEN', 'UNDER_REVIEW'))::text AS still_open
           FROM app.disputes WHERE created_at >= ${P} AND created_at < ${E}
          GROUP BY 1 ORDER BY 1`,
          period,
        ),
        // Complaints per agent point: business names, never the customer.
        this.pool.query<Row>(
          `SELECT d.agent_point_id AS point_id, l.name, l.city, count(*)::text AS count
           FROM app.disputes d JOIN app.merchant_locations l ON l.id = d.agent_point_id
          WHERE d.created_at >= ${P} AND d.created_at < ${E}
          GROUP BY 1, 2, 3 ORDER BY count(*) DESC, l.name LIMIT 20`,
          period,
        ),
        this.pool.query<Row>(`SELECT circuit FROM app.circuits WHERE stopped ORDER BY circuit`),
        // Repeats of a financial request that ran nothing (same Idempotency-Key).
        this.pool.query<Row>(
          `SELECT outcome, count(*)::text AS count FROM app.idempotency_replays
          WHERE at >= ${P} AND at < ${E} GROUP BY 1`,
          period,
        ),
        // Cash reduction per whole calendar month touched by the period (accounting time zone), in the home country's currency. Money
        // enters once, from outside: cash deposits and settled bank fundings. Transfers inside
        // the system are uses, never new entries, so the same money is not counted twice.
        this.pool.query<Row>(
          `WITH months AS (
           SELECT m::date AS month,
                  (m::timestamp AT TIME ZONE app.accounting_time_zone()) AS starts,
                  ((m + interval '1 month')::timestamp AT TIME ZONE app.accounting_time_zone()) AS ends
             FROM generate_series(date_trunc('month', $1::date), date_trunc('month', $2::date),
                                  interval '1 month') AS m),
         flows AS (
           SELECT 'ENTRY' AS kind, principal_minor AS amount, completed_at AS at, NULL::uuid AS who
             FROM app.cash_operations
            WHERE kind = 'DEPOSIT' AND status = 'COMPLETED' AND currency = $3
           UNION ALL
           SELECT 'ENTRY', amount_minor, settled_at, NULL
             FROM app.funding_requests WHERE status = 'SETTLED' AND currency = $3
           UNION ALL
           SELECT 'WITHDRAWAL', c.principal_minor, c.completed_at, pa.user_id
             FROM app.cash_operations c JOIN app.payment_accounts pa ON pa.id = c.customer_account_id
            WHERE c.kind = 'WITHDRAWAL' AND c.status = 'COMPLETED' AND c.currency = $3
           UNION ALL
           SELECT 'PAYMENT', o.principal_minor, o.completed_at, NULL
             FROM app.payment_orders o JOIN app.payment_accounts pa ON pa.id = o.payer_account_id
            WHERE o.status = 'COMPLETED' AND o.currency = $3 AND pa.organization_id IS NULL)
         SELECT to_char(m.month, 'YYYY-MM') AS month,
                count(f.kind) FILTER (WHERE f.kind = 'ENTRY')::text AS entries,
                coalesce(sum(f.amount) FILTER (WHERE f.kind = 'ENTRY'), 0)::text AS entered,
                count(f.kind) FILTER (WHERE f.kind = 'WITHDRAWAL')::text AS withdrawals,
                coalesce(sum(f.amount) FILTER (WHERE f.kind = 'WITHDRAWAL'), 0)::text AS withdrawn,
                count(DISTINCT f.who) FILTER (WHERE f.kind = 'WITHDRAWAL')::text AS people_withdrawing,
                count(f.kind) FILTER (WHERE f.kind = 'PAYMENT')::text AS payments,
                coalesce(sum(f.amount) FILTER (WHERE f.kind = 'PAYMENT'), 0)::text AS paid
           FROM months m LEFT JOIN flows f ON f.at >= m.starts AND f.at < m.ends
          GROUP BY m.month ORDER BY m.month`,
          [from, to, home],
        ),
      ]);

    const p = people.rows[0]!;
    const kinds = [...new Set(payments.rows.map((r) => r['kind']!))].sort();
    const statusCount = (kind: string, status: string) =>
      n(payments.rows.find((r) => r['kind'] === kind && r['status'] === status)?.['count']);
    const a = agents.rows[0]!;
    const outcome = (o: string) => n(risk.rows.find((r) => r['outcome'] === o)?.['count']);
    const review = (d: string) => n(reviews.rows.find((r) => r['decision'] === d)?.['count']);
    const due = (d: string) => n(reconciliation.rows.find((r) => r['due'] === d)?.['count']);
    const served = n(a['withdrawals_completed']);
    const notServed = n(a['withdrawals_not_served']);

    await this.audit.record({
      actorUserId: userId,
      action: 'OPS_DASHBOARD_VIEWED',
      objectType: 'dashboard',
      objectId: `${from}..${to}`,
      correlationId,
    });
    return {
      from,
      to,
      business: {
        persons_created: n(p['persons_created']),
        accounts_created: n(p['accounts_created']),
        verified_accounts: n(p['verified_accounts']),
        active_users: n(p['active_users']),
        repeat_users: n(p['repeat_users']),
        retention: {
          active_previous_period: n(p['active_before']),
          still_active: n(p['retained']),
          rate_bp: rate(n(p['retained']), n(p['active_before'])),
        },
        merchants_collecting: n(merchants.rows[0]?.['collecting']),
        payments: kinds.map((kind) => {
          const completed = statusCount(kind, 'COMPLETED');
          const failed = statusCount(kind, 'FAILED');
          const t = timing.rows.find((r) => r['kind'] === kind);
          return {
            kind,
            created: payments.rows
              .filter((r) => r['kind'] === kind)
              .reduce((s, r) => s + n(r['count']), 0),
            completed,
            failed,
            abandoned: statusCount(kind, 'EXPIRED') + statusCount(kind, 'CANCELLED'),
            in_progress:
              statusCount(kind, 'AWAITING_AUTHORIZATION') +
              statusCount(kind, 'AWAITING_REVIEW') +
              statusCount(kind, 'AUTHORIZED') +
              statusCount(kind, 'PROCESSING'),
            // Abandoned quotes are not failures: success among authorized orders that ended.
            success_rate_bp: rate(completed, completed + failed),
            execution_seconds: t
              ? { p50: Math.round(n(t['p50'])), p95: Math.round(n(t['p95'])) }
              : null,
          };
        }),
        agents: {
          points_active: n(a['points_active']),
          points_serving: n(a['points_serving']),
          tills_open_now: n(a['tills_open']),
          deposits: n(a['deposits']),
          withdrawals_completed: served,
          withdrawals_not_served: notServed,
          withdrawal_service_rate_bp: rate(served, served + notServed),
          delivery_seconds_p50:
            a['delivery_p50'] === null ? null : Math.round(n(a['delivery_p50'])),
        },
        // Spec ch. 24, by calendar month (confirmed by Marc, 2026-12-04). Rates compare volumes
        // without showing them; a rate above 100 % spends money that entered in earlier months.
        cash_reduction: {
          period: 'MONTH' as const,
          currency: home,
          months: cash.rows.map((m) => {
            const entered = BigInt(m['entered'] ?? '0');
            const share = (part: string | null | undefined) =>
              entered > 0n ? Number((BigInt(part ?? '0') * 10_000n) / entered) : null;
            return {
              month: m['month'],
              entries: n(m['entries']),
              withdrawals: n(m['withdrawals']),
              people_withdrawing: n(m['people_withdrawing']),
              electronic_payments: n(m['payments']),
              cash_out_rate_bp: share(m['withdrawn']),
              electronic_use_rate_bp: share(m['paid']),
            };
          }),
          // No circuit lets a merchant take cash out yet.
          merchant_withdrawals: 'NOT_AVAILABLE' as const,
        },
      },
      security: {
        uncertain_now: {
          payments: buckets(uncertain.rows.filter((r) => r['kind'] === 'PAYMENT')),
          cash_withdrawals: buckets(uncertain.rows.filter((r) => r['kind'] === 'CASH_WITHDRAWAL')),
        },
        reconciliation_open: { on_time: due('ON_TIME'), overdue: due('OVERDUE') },
        risk_decisions: {
          allowed: outcome('ALLOW'),
          step_up: outcome('STEP_UP'),
          held_for_review: outcome('REVIEW'),
          denied: outcome('DENY'),
        },
        reviews: {
          let_through: review('CAPTURE'),
          refused: review('RELEASE'),
        },
        pins_now: { locked: n(pins.rows[0]?.['locked']), blocked: n(pins.rows[0]?.['blocked']) },
        recoveries: recoveries.rows.map((r) => ({
          method: r['method'],
          status: r['status'],
          count: n(r['count']),
        })),
        disputes: disputes.rows.map((r) => ({
          category: r['category'],
          opened: n(r['opened']),
          still_open: n(r['still_open']),
        })),
        disputes_by_point: disputesByPoint.rows.map((r) => ({
          point_id: r['point_id'],
          name: r['name'],
          city: r['city'],
          count: n(r['count']),
        })),
        duplicates_absorbed: {
          replayed: n(replays.rows.find((r) => r['outcome'] === 'REPLAYED')?.['count']),
          refused_while_running: n(
            replays.rows.find((r) => r['outcome'] === 'IN_PROGRESS')?.['count'],
          ),
        },
        circuits_stopped: circuits.rows.map((r) => r['circuit']),
      },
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

import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import type { AppConfig } from '../config.js';
import { LedgerError } from '../ledger/ledger.errors.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { businessDate } from '../payments/authorization.service.js';
import { enqueueOutbox } from '../payments/views.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { OPERATIONS_POLICY } from './operations.policy.js';
import { StaffAccessService } from './staff-access.service.js';
import type { StaffRole } from './staff.js';

export const OPERATION_TYPES = [
  'INTERNAL_TRANSFER',
  'MERCHANT_PAYMENT',
  'BILL_PAYMENT',
  'REFUND',
  'CASH_DEPOSIT',
  'CASH_WITHDRAWAL',
  'PAYROLL',
  'GROUP_CONTRIBUTION',
  'WALLET_TOPUP',
  'CARD_TOPUP',
  'INBOUND_TRANSFER',
] as const;
export type Rounding = 'DOWN' | 'UP' | 'HALF_UP';

export interface FeeRuleInput {
  rule_code: string;
  operation_type: (typeof OPERATION_TYPES)[number];
  country: string;
  currency: string;
  min_amount_minor: string;
  max_amount_minor: string | null;
  fixed_minor: string;
  rate_bp: number;
  floor_minor: string;
  cap_minor: string | null;
  rounding: Rounding;
  effective_from: string;
  justification: string;
}
export interface TaxRuleInput {
  tax_code: string;
  jurisdiction: string;
  operation_type: (typeof OPERATION_TYPES)[number];
  currency: string;
  legal_basis: string;
  collector: string;
  base: 'PRINCIPAL' | 'FEE';
  fixed_minor: string;
  rate_bp: number;
  threshold_minor: string;
  cap_minor: string | null;
  rounding: Rounding;
  effective_from: string;
}

export type FinanceRequestInput =
  | { kind: 'FEE_RULE_CHANGE'; reason: string; action: 'NEW_VERSION'; rule: FeeRuleInput }
  | { kind: 'TAX_RULE_CHANGE'; reason: string; action: 'NEW_VERSION'; rule: TaxRuleInput }
  | {
      kind: 'FEE_RULE_CHANGE' | 'TAX_RULE_CHANGE';
      reason: string;
      action: 'END';
      rule_id: string;
      ends_at: string;
    }
  | {
      kind: 'ADJUSTMENT';
      reason: string;
      reconciliation_item_id: string;
      account_number: string;
      direction: 'CREDIT' | 'DEBIT';
      counterpart: 'SUSPENSE' | 'LOSSES_AND_RETURNS';
      amount_minor: string;
    }
  | { kind: 'RECONCILIATION_CLOSE'; reason: string; reconciliation_item_id: string };

export const FINANCE_REQUEST_KINDS = [
  'FEE_RULE_CHANGE',
  'TAX_RULE_CHANGE',
  'ADJUSTMENT',
  'RECONCILIATION_CLOSE',
] as const;
export const isFinanceRequest = (input: { kind: string }): input is FinanceRequestInput =>
  (FINANCE_REQUEST_KINDS as readonly string[]).includes(input.kind);

export interface FinanceRequestRow {
  id: string;
  kind: string;
  case_id: string | null;
  payload: Record<string, unknown>;
  initiated_by: string;
  decided_by: string | null;
}

interface Prepared {
  payload: Record<string, unknown>;
  caseId: string | null;
  customerUserId: string | null;
}

/** The columns a portal request may set on each table, in the order of the approved payload. */
const FEE_COLUMNS = [
  'rule_code',
  'version',
  'operation_type',
  'country',
  'currency',
  'channel',
  'min_amount_minor',
  'max_amount_minor',
  'fixed_minor',
  'rate_bp',
  'floor_minor',
  'cap_minor',
  'rounding',
  'placeholder',
  'justification',
] as const;
const TAX_COLUMNS = [
  'tax_code',
  'version',
  'jurisdiction',
  'operation_type',
  'currency',
  'legal_basis',
  'liable_party',
  'collector',
  'base',
  'fixed_minor',
  'rate_bp',
  'threshold_minor',
  'cap_minor',
  'rounding',
  'placeholder',
] as const;

const RULE_READERS: readonly StaffRole[] = ['FINANCE', 'COMPLIANCE', 'AUDITOR'];
const CHECK_READERS: readonly StaffRole[] = ['FINANCE', 'AUDITOR'];

/**
 * Finance in the operations portal (spec ch. 13, 15; ADR-0015). Pricing rules change only by an
 * approved two-person request, as a new version (never an edit); reconciliation items are
 * resolved only by an approved adjustment or closing. This service prepares and applies those
 * requests for the requests service; the database refuses the effects without them.
 */
@Injectable()
export class FinanceService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly ledger: LedgerService,
    private readonly access: StaffAccessService,
    private readonly audit: AuditService,
  ) {}

  // ---- reads ----

  /** Every version of every rule, newest first: what applies, what is planned, what ended. */
  async rules(userId: string) {
    await this.requireRole(this.pool, userId, RULE_READERS);
    const fees = await this.pool.query<Record<string, unknown>>(
      `SELECT id, rule_code, version, operation_type, country, currency, min_amount_minor::text,
              max_amount_minor::text, fixed_minor::text, rate_bp, floor_minor::text, cap_minor::text,
              rounding, effective_from, effective_to, placeholder, justification, prepared_by,
              approved_by, approved_at, request_id
         FROM app.fee_rules ORDER BY rule_code, version DESC`,
    );
    const taxes = await this.pool.query<Record<string, unknown>>(
      `SELECT id, tax_code, version, jurisdiction, operation_type, currency, legal_basis, liable_party,
              collector, base, fixed_minor::text, rate_bp, threshold_minor::text, cap_minor::text,
              rounding, effective_from, effective_to, placeholder, prepared_by, approved_by,
              approved_at, request_id
         FROM app.tax_rules ORDER BY tax_code, version DESC`,
    );
    const now = Date.now();
    const state = (r: Record<string, unknown>) => {
      const from = (r['effective_from'] as Date).getTime();
      const to = r['effective_to'] ? (r['effective_to'] as Date).getTime() : null;
      if (!r['approved_by']) return 'UNAPPROVED';
      if (from > now) return 'PLANNED';
      if (to !== null && to <= now) return 'ENDED';
      return 'IN_EFFECT';
    };
    const shape = (r: Record<string, unknown>) => ({
      ...r,
      rule_id: r['id'],
      id: undefined,
      state: state(r),
      effective_from: (r['effective_from'] as Date).toISOString(),
      effective_to: r['effective_to'] ? (r['effective_to'] as Date).toISOString() : null,
      approved_at: r['approved_at'] ? (r['approved_at'] as Date).toISOString() : null,
    });
    return {
      fee_rules: fees.rows.map(shape),
      tax_rules: taxes.rows.map(shape),
      simulation: this.config.appEnv !== 'production',
    };
  }

  /** The daily checks, newest first. */
  async checkRuns(userId: string) {
    await this.requireRole(this.pool, userId, CHECK_READERS);
    const { rows } = await this.pool.query<{
      id: string;
      business_date: string;
      status: string;
      findings: number;
      started_at: Date;
      finished_at: Date;
    }>(
      `SELECT id, business_date::text, status, findings, started_at, finished_at
         FROM app.ledger_check_runs ORDER BY business_date DESC LIMIT 60`,
    );
    return {
      runs: rows.map((r) => ({
        run_id: r.id,
        business_date: r.business_date,
        status: r.status,
        findings: r.findings,
        started_at: r.started_at.toISOString(),
        finished_at: r.finished_at.toISOString(),
      })),
    };
  }

  /** A partner settlement that does not match: FINANCE opens the item (never a balance change). */
  async reportMismatch(
    userId: string,
    input: { currency: string; difference_minor: string; description: string },
    correlationId: string | null,
  ) {
    await this.requireRole(this.pool, userId, ['FINANCE']);
    await requireKnown(this.pool, null, input.currency);
    const { rows } = await this.pool.query<{ id: string; reference: string }>(
      `INSERT INTO app.reconciliation_items (reference, source, kind, fingerprint, currency,
                                             difference_minor, description, opened_by, due_at)
       VALUES ('RC-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)), 'FINANCE',
               'SETTLEMENT_MISMATCH', 'finance:' || gen_random_uuid(), $1, $2, $3, $4,
               now() + make_interval(secs => $5))
       RETURNING id, reference`,
      [
        input.currency,
        input.difference_minor,
        input.description,
        userId,
        OPERATIONS_POLICY.reconciliationDueSeconds,
      ],
    );
    await this.audit.record({
      actorUserId: userId,
      action: 'OPS_RECONCILIATION_OPENED',
      objectType: 'reconciliation_item',
      objectId: rows[0]!.id,
      correlationId,
    });
    return { reconciliation_item_id: rows[0]!.id, reference: rows[0]!.reference };
  }

  // ---- two-person requests (called by the requests service) ----

  async prepare(db: Queryable, userId: string, input: FinanceRequestInput): Promise<Prepared> {
    if (input.kind === 'ADJUSTMENT' || input.kind === 'RECONCILIATION_CLOSE') {
      return this.prepareResolution(db, userId, input);
    }
    if (input.action === 'END') return this.prepareEnd(db, input);
    if (input.kind === 'FEE_RULE_CHANGE') return this.prepareFee(db, input.rule);
    return this.prepareTax(db, input.rule);
  }

  async apply(db: Queryable, r: FinanceRequestRow): Promise<Record<string, unknown>> {
    if (r.kind === 'ADJUSTMENT' || r.kind === 'RECONCILIATION_CLOSE') {
      return this.applyResolution(db, r);
    }
    return this.applyRule(db, r);
  }

  private async prepareFee(db: Queryable, rule: FeeRuleInput): Promise<Prepared> {
    const from = this.futureDate(rule.effective_from);
    await requireKnown(db, { field: 'country', code: rule.country }, rule.currency);
    if (
      rule.max_amount_minor !== null &&
      BigInt(rule.max_amount_minor) <= BigInt(rule.min_amount_minor)
    ) {
      throw invalid('max_amount_minor');
    }
    if (rule.cap_minor !== null && BigInt(rule.cap_minor) < BigInt(rule.floor_minor)) {
      throw invalid('cap_minor');
    }
    const next = await db.query<{ v: number }>(
      'SELECT coalesce(max(version), 0) + 1 AS v FROM app.fee_rules WHERE rule_code = $1',
      [rule.rule_code],
    );
    const ends = await this.currentVersion(db, 'fee_rules', 'rule_code', rule.rule_code, from);
    return {
      caseId: null,
      customerUserId: null,
      payload: {
        action: 'NEW_VERSION',
        rule: {
          rule_code: rule.rule_code,
          version: String(next.rows[0]!.v),
          operation_type: rule.operation_type,
          country: rule.country,
          currency: rule.currency,
          channel: 'APP',
          min_amount_minor: rule.min_amount_minor,
          max_amount_minor: rule.max_amount_minor,
          fixed_minor: rule.fixed_minor,
          rate_bp: String(rule.rate_bp),
          floor_minor: rule.floor_minor,
          cap_minor: rule.cap_minor,
          rounding: rule.rounding,
          placeholder: String(this.placeholder),
          justification: rule.justification,
          effective_from: from.toISOString(),
        },
        ...(ends ? { ends_rule_id: ends, ends_at: from.toISOString() } : {}),
      },
    };
  }

  private async prepareTax(db: Queryable, rule: TaxRuleInput): Promise<Prepared> {
    const from = this.futureDate(rule.effective_from);
    await requireKnown(db, { field: 'jurisdiction', code: rule.jurisdiction }, rule.currency);
    const next = await db.query<{ v: number }>(
      'SELECT coalesce(max(version), 0) + 1 AS v FROM app.tax_rules WHERE tax_code = $1',
      [rule.tax_code],
    );
    const ends = await this.currentVersion(db, 'tax_rules', 'tax_code', rule.tax_code, from);
    return {
      caseId: null,
      customerUserId: null,
      payload: {
        action: 'NEW_VERSION',
        rule: {
          tax_code: rule.tax_code,
          version: String(next.rows[0]!.v),
          jurisdiction: rule.jurisdiction,
          operation_type: rule.operation_type,
          currency: rule.currency,
          legal_basis: rule.legal_basis,
          liable_party: 'PAYER',
          collector: rule.collector,
          base: rule.base,
          fixed_minor: rule.fixed_minor,
          rate_bp: String(rule.rate_bp),
          threshold_minor: rule.threshold_minor,
          cap_minor: rule.cap_minor,
          rounding: rule.rounding,
          placeholder: String(this.placeholder),
          effective_from: from.toISOString(),
        },
        ...(ends ? { ends_rule_id: ends, ends_at: from.toISOString() } : {}),
      },
    };
  }

  private async prepareEnd(
    db: Queryable,
    input: Extract<FinanceRequestInput, { action: 'END' }>,
  ): Promise<Prepared> {
    const table = input.kind === 'FEE_RULE_CHANGE' ? 'fee_rules' : 'tax_rules';
    const at = this.futureDate(input.ends_at);
    const { rows } = await db.query<{ effective_from: Date; effective_to: Date | null }>(
      `SELECT effective_from, effective_to FROM app.${table} WHERE id = $1 AND approved_by IS NOT NULL`,
      [input.rule_id],
    );
    const r = rows[0];
    if (!r) throw new ApiError('NOT_FOUND', 'Not found');
    if ((r.effective_to && r.effective_to <= at) || r.effective_from >= at) {
      throw new ApiError('CONFLICT', 'This rule cannot end on this date', {
        reason: 'RULE_ALREADY_ENDED',
      });
    }
    return {
      caseId: null,
      customerUserId: null,
      payload: { action: 'END', ends_rule_id: input.rule_id, ends_at: at.toISOString() },
    };
  }

  private async applyRule(db: Queryable, r: FinanceRequestRow) {
    const fee = r.kind === 'FEE_RULE_CHANGE';
    const table = fee ? 'fee_rules' : 'tax_rules';
    const p = r.payload;
    const endsAt = p['ends_at'] as string | undefined;
    const rule = p['rule'] as Record<string, string | null> | undefined;
    const startsAt = rule?.['effective_from'] ?? endsAt;
    // What was approved for later must still be later: never a retroactive price.
    if (startsAt && new Date(startsAt).getTime() <= Date.now()) {
      throw new ApiError('CONFLICT', 'The effective date has passed; prepare a new request', {
        reason: 'EFFECTIVE_DATE_PASSED',
      });
    }
    if (endsAt) {
      const ended = await db.query(
        `UPDATE app.${table} SET effective_to = $2
          WHERE id = $1 AND (effective_to IS NULL OR effective_to > $2)`,
        [p['ends_rule_id'], endsAt],
      );
      if (ended.rowCount !== 1) {
        throw new ApiError('CONFLICT', 'This rule has already ended', {
          reason: 'RULE_ALREADY_ENDED',
        });
      }
    }
    let ruleId: string | null = null;
    if (rule) {
      const columns = fee ? FEE_COLUMNS : TAX_COLUMNS;
      const values = columns.map((c) => rule[c] ?? null);
      const { rows } = await db
        .query<{ id: string }>(
          `INSERT INTO app.${table} (${columns.join(', ')}, effective_from, prepared_by, approved_by,
                                    approved_at, request_id)
           VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}, $${columns.length + 1},
                   $${columns.length + 2}, $${columns.length + 3}, now(), $${columns.length + 4})
           RETURNING id`,
          [...values, rule['effective_from'], r.initiated_by, r.decided_by, r.id],
        )
        .catch(rethrowRule);
      ruleId = rows[0]!.id;
    }
    // Overlaps are checked now, not at commit, so that the refusal can be explained.
    await db
      .query(`SET CONSTRAINTS app.${table.replace('rules', 'rules_no_overlap')} IMMEDIATE`)
      .catch(rethrowRule);
    return {
      ...(ruleId ? { rule_id: ruleId } : {}),
      ...(endsAt ? { ended_rule_id: p['ends_rule_id'], ends_at: endsAt } : {}),
    };
  }

  private async prepareResolution(
    db: Queryable,
    userId: string,
    input: Extract<FinanceRequestInput, { kind: 'ADJUSTMENT' | 'RECONCILIATION_CLOSE' }>,
  ): Promise<Prepared> {
    const item = await this.item(db, input.reconciliation_item_id, true);
    if (item.status !== 'UNDER_REVIEW') {
      throw new ApiError('CONFLICT', 'This item cannot be resolved now', {
        reason: item.status === 'OPEN' ? 'CASE_NOT_TAKEN' : 'CASE_DECIDED',
      });
    }
    if (input.kind === 'RECONCILIATION_CLOSE') {
      return { caseId: item.id, customerUserId: null, payload: {} };
    }
    const account = await this.account(db, input.account_number);
    if (account.currency !== item.currency) {
      throw new ApiError('CONFLICT', 'The account is not in the item currency', {
        reason: 'ACCOUNT_UNAVAILABLE',
      });
    }
    if (account.customer) {
      await this.access.open(db, {
        staffUserId: userId,
        subjectUserId: account.customer,
        caseType: 'RECONCILIATION',
        caseId: item.id,
        purpose: 'CASE_REQUEST',
      });
    }
    const amount = BigInt(input.amount_minor);
    if (input.direction === 'DEBIT' && amount > account.available) {
      throw new ApiError('CONFLICT', 'An adjustment never makes a balance negative', {
        reason: 'ADJUSTMENT_WOULD_OVERDRAW',
      });
    }
    return {
      caseId: item.id,
      customerUserId: account.customer,
      payload: {
        account_number: account.number,
        payment_account_id: account.id,
        direction: input.direction,
        counterpart: input.counterpart,
        amount_minor: amount.toString(),
        currency: account.currency,
      },
    };
  }

  private async applyResolution(db: Queryable, r: FinanceRequestRow) {
    const item = await this.item(db, r.case_id!, true);
    if (item.status !== 'UNDER_REVIEW') {
      throw new ApiError('CONFLICT', 'This item is already resolved', { reason: 'CASE_DECIDED' });
    }
    if (r.kind === 'RECONCILIATION_CLOSE') {
      await db.query(
        `UPDATE app.reconciliation_items
            SET status = 'RESOLVED', resolution = 'CLOSED_NO_ADJUSTMENT', resolution_request_id = $2,
                resolved_at = now(), updated_at = now()
          WHERE id = $1`,
        [item.id, r.id],
      );
      return { reconciliation_item_id: item.id };
    }
    const p = r.payload;
    const { rows } = await db.query<{
      ledger_account_id: string;
      legal_entity: string;
      currency: string;
      status: string;
    }>(
      `SELECT ledger_account_id, legal_entity, currency, status FROM app.payment_accounts WHERE id = $1`,
      [p['payment_account_id']],
    );
    const holder = rows[0];
    if (!holder?.ledger_account_id || !['ACTIVE', 'RESTRICTED'].includes(holder.status)) {
      throw new ApiError('CONFLICT', 'The account cannot be adjusted', {
        reason: 'ACCOUNT_UNAVAILABLE',
      });
    }
    const family = p['counterpart'] as 'SUSPENSE' | 'LOSSES_AND_RETURNS';
    const counterpart = await this.ledger.systemAccount(
      {
        legalEntity: holder.legal_entity,
        currency: holder.currency,
        family,
        code: `${family}:ADJUSTMENT`,
        // A clearing account: an adjustment may leave it on either side until it is cleared.
        allowNegative: true,
      },
      db,
    );
    const amount = BigInt(p['amount_minor'] as string);
    const credit = p['direction'] === 'CREDIT';
    const lines = [
      {
        accountId: credit ? counterpart : holder.ledger_account_id,
        side: 'DEBIT' as const,
        amountMinor: amount,
        businessRef: 'ADJUSTMENT',
      },
      {
        accountId: credit ? holder.ledger_account_id : counterpart,
        side: 'CREDIT' as const,
        amountMinor: amount,
        businessRef: 'ADJUSTMENT',
      },
    ];
    const posted = await this.ledger
      .post(
        {
          reference: `adjustment:${r.id}`,
          legalEntity: holder.legal_entity,
          currency: holder.currency,
          businessDate: await businessDate(db),
          originOrderRef: item.id,
          lines,
        },
        db,
      )
      .catch((err: unknown) => {
        if (err instanceof LedgerError && err.code === 'INSUFFICIENT_FUNDS') {
          throw new ApiError('CONFLICT', 'An adjustment never makes a balance negative', {
            reason: 'ADJUSTMENT_WOULD_OVERDRAW',
          });
        }
        throw err;
      });
    await db.query(
      `UPDATE app.reconciliation_items
          SET status = 'RESOLVED', resolution = 'ADJUSTED', resolution_request_id = $2,
              adjustment_transaction_id = $3, resolved_at = now(), updated_at = now()
        WHERE id = $1`,
      [item.id, r.id, posted.transactionId],
    );
    await enqueueOutbox(db, {
      topic: 'ledger.adjusted',
      aggregateType: 'reconciliation_item',
      aggregateId: item.id,
      dedupeKey: `${item.id}:adjusted`,
      payload: {
        reconciliation_item_id: item.id,
        payment_account_id: String(p['payment_account_id']),
      },
    });
    return {
      reconciliation_item_id: item.id,
      transaction_id: posted.transactionId,
      amount_minor: amount.toString(),
    };
  }

  // ---- helpers ----

  /** Rules made here are fictional outside production (CLAUDE.md: never invent a real price). */
  private get placeholder(): boolean {
    return this.config.appEnv !== 'production';
  }

  private futureDate(iso: string): Date {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) throw invalid('effective_from');
    if (d.getTime() <= Date.now()) {
      throw new ApiError('VALIDATION_FAILED', 'A pricing change takes effect in the future', {
        reason: 'EFFECTIVE_DATE_PASSED',
        fields: ['effective_from'],
      });
    }
    return d;
  }

  /** The approved version still in effect at `from` (or later): it ends when the new one starts. */
  private async currentVersion(
    db: Queryable,
    table: 'fee_rules' | 'tax_rules',
    codeColumn: 'rule_code' | 'tax_code',
    code: string,
    from: Date,
  ): Promise<string | null> {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM app.${table}
        WHERE ${codeColumn} = $1 AND approved_by IS NOT NULL AND effective_from < $2
          AND (effective_to IS NULL OR effective_to > $2)
        ORDER BY version DESC LIMIT 1`,
      [code, from],
    );
    return rows[0]?.id ?? null;
  }

  private async item(db: Queryable, id: string, lock: boolean) {
    const { rows } = await db.query<{ id: string; status: string; currency: string }>(
      `SELECT id, status, currency FROM app.reconciliation_items WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }

  /** A holder account by its public number: the person (or business owner) it belongs to. */
  private async account(db: Queryable, accountNumber: string) {
    const { rows } = await db.query<{
      id: string;
      account_number: string;
      currency: string;
      customer: string | null;
      available: string;
    }>(
      `SELECT pa.id, pa.account_number, pa.currency,
              coalesce(pa.user_id, o.created_by_user_id) AS customer,
              (b.posted_minor - b.held_minor)::text AS available
         FROM app.payment_accounts pa
         LEFT JOIN app.organizations o ON o.id = pa.organization_id
         JOIN ledger.account_balances b ON b.account_id = pa.ledger_account_id
        WHERE pa.account_number = $1 AND pa.status IN ('ACTIVE', 'RESTRICTED')`,
      [accountNumber.replace(/\s+/g, '').toUpperCase()],
    );
    const r = rows[0];
    if (!r) {
      throw new ApiError('VALIDATION_FAILED', 'Unknown account', { reason: 'CUSTOMER_NOT_FOUND' });
    }
    return {
      id: r.id,
      number: r.account_number,
      currency: r.currency,
      customer: r.customer,
      available: BigInt(r.available),
    };
  }

  private async requireRole(db: Queryable, userId: string, roles: readonly StaffRole[]) {
    const { rows } = await db.query<{ role: StaffRole }>(
      `SELECT g.role FROM app.staff_role_grants g JOIN app.staff_members m ON m.user_id = g.staff_user_id
        WHERE g.staff_user_id = $1 AND g.revoked_at IS NULL AND m.status = 'ACTIVE'`,
      [userId],
    );
    if (!rows.some((r) => roles.includes(r.role))) {
      throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    }
  }
}

/**
 * Countries and currencies are configuration (app.countries, ledger.currencies, ADR-0026): a rule
 * or an item may name any of them, never one that does not exist.
 */
async function requireKnown(
  db: Queryable,
  country: { field: string; code: string } | null,
  currency: string,
): Promise<void> {
  const { rows } = await db.query<{ country: boolean; currency: boolean }>(
    `SELECT ($1::text IS NULL OR EXISTS (SELECT 1 FROM app.countries WHERE code = $1)) AS country,
            EXISTS (SELECT 1 FROM ledger.currencies WHERE code = $2) AS currency`,
    [country?.code ?? null, currency],
  );
  if (country && !rows[0]!.country) throw invalid(country.field);
  if (!rows[0]!.currency) throw invalid('currency');
}

function invalid(field: string) {
  return new ApiError('VALIDATION_FAILED', 'Invalid rule', { fields: [field] });
}

/** An overlapping or out-of-range rule is explained, never a server error. */
function rethrowRule(err: unknown): never {
  const e = err as { code?: string };
  if (e?.code === '23P01') {
    throw new ApiError('CONFLICT', 'Another approved rule already covers this period', {
      reason: 'RULE_OVERLAP',
    });
  }
  if (e?.code === '23514' || e?.code === '23503') {
    throw new ApiError('VALIDATION_FAILED', 'This rule is not valid', {
      reason: 'RULE_INVALID',
    });
  }
  throw err;
}

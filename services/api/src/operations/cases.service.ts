import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { AccountsService } from '../accounts/accounts.service.js';
import { isValidAccountNumber } from '../accounts/account-number.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { OrganizationsService } from '../organizations/organizations.service.js';
import { AuthorizationService, businessDate } from '../payments/authorization.service.js';
import { displayName } from '../payments/beneficiaries.service.js';
import { restrictionReason } from '../agents/disputes.policy.js';
import { enqueueOutbox, type OrderRow } from '../payments/views.js';
import { PG_POOL } from '../tokens.js';
import { ClosureService } from '../privacy/closure.service.js';
import { DataRightsService } from '../privacy/data-rights.service.js';
import { StaffAccessService } from './staff-access.service.js';
import type { StaffRole } from './staff.js';

export const CASE_TYPES = [
  'RISK_REVIEW',
  'RECOVERY',
  'KYC',
  'KYB',
  'DISPUTE',
  'RECONCILIATION',
  'CLOSURE',
  'DATA_RIGHTS',
  'SUPPORT',
] as const;
export type CaseType = (typeof CASE_TYPES)[number];

export const DECISIONS = {
  RISK_REVIEW: ['CAPTURE', 'RELEASE'],
  RECOVERY: ['REJECT'],
  KYC: ['APPROVE', 'REJECT'],
  KYB: ['APPROVE', 'REJECT'],
  // LIFT_RESTRICTION: an "account compromised" case only (ADR-0022), not a final decision.
  DISPUTE: ['TAKE', 'NOTE', 'REJECT', 'CLOSE_NO_CREDIT', 'LIFT_RESTRICTION'],
  // Resolved only by a two-person request (ADR-0015): one person takes the item and adds notes.
  RECONCILIATION: ['TAKE', 'NOTE'],
  // ADR-0016: support closes an empty account or refuses; compliance answers a data request.
  CLOSURE: ['CLOSE', 'REJECT'],
  DATA_RIGHTS: ['ANSWER', 'REJECT'],
  // ADR-0023: the note of REPLY is the answer the customer reads.
  SUPPORT: ['TAKE', 'REPLY', 'CLOSE'],
} as const satisfies Record<CaseType, readonly string[]>;
export type Decision = (typeof DECISIONS)[CaseType][number];

/** Who sees each queue (and opens its cases); auditors read everything, decide nothing. */
const READERS: Record<CaseType, readonly StaffRole[]> = {
  RISK_REVIEW: ['FRAUD', 'AUDITOR'],
  RECOVERY: ['SUPPORT', 'COMPLIANCE', 'AUDITOR'],
  KYC: ['COMPLIANCE', 'AUDITOR'],
  KYB: ['COMPLIANCE', 'AUDITOR'],
  DISPUTE: ['SUPPORT', 'FINANCE', 'AUDITOR'],
  RECONCILIATION: ['FINANCE', 'AUDITOR'],
  CLOSURE: ['SUPPORT', 'COMPLIANCE', 'AUDITOR'],
  DATA_RIGHTS: ['COMPLIANCE', 'SUPPORT', 'AUDITOR'],
  SUPPORT: ['SUPPORT', 'AUDITOR'],
};
/** Who decides each case alone (same table as app.ops_review_role). */
const DECIDER: Record<CaseType, StaffRole> = {
  RISK_REVIEW: 'FRAUD',
  RECOVERY: 'SUPPORT',
  KYC: 'COMPLIANCE',
  KYB: 'COMPLIANCE',
  DISPUTE: 'SUPPORT',
  RECONCILIATION: 'FINANCE',
  CLOSURE: 'SUPPORT',
  DATA_RIGHTS: 'COMPLIANCE',
  SUPPORT: 'SUPPORT',
};

/** Cases someone takes first (OPEN → UNDER_REVIEW), then decides. */
const TAKEN: readonly CaseType[] = ['DISPUTE', 'RECONCILIATION', 'SUPPORT'];
/** A taken case: UNDER_REVIEW, or for a support case any status after OPEN. */
const isTaken = (type: CaseType, status: string) =>
  type === 'SUPPORT' ? status !== 'OPEN' : status === 'UNDER_REVIEW';

export type CaseRequestInput =
  | { kind: 'RECOVERY_APPROVAL'; reason: string; recovery_case_id: string }
  | { kind: 'DISPUTE_CREDIT'; reason: string; dispute_id: string; amount_minor: string };

export interface CaseRequestRow {
  id: string;
  kind: string;
  case_id: string | null;
  customer_user_id: string | null;
  payload: Record<string, unknown>;
}

interface Me {
  userId: string;
  roles: StaffRole[];
}

interface QueueItem {
  case_type: CaseType;
  case_id: string;
  reference: string | null;
  status: string;
  label: string | null;
  currency: string | null;
  amount_minor: string | null;
  assigned_to: string | null;
  pending_request_id: string | null;
  created_at: string;
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** A queue row as shown: the customer column serves the search only, a queue never says who. */
function toItem(r: Omit<QueueItem, 'created_at'> & { created: Date }): QueueItem {
  return {
    case_type: r.case_type,
    case_id: r.case_id,
    reference: r.reference,
    status: r.status,
    label: r.label,
    currency: r.currency,
    amount_minor: r.amount_minor,
    assigned_to: r.assigned_to,
    pending_request_id: r.pending_request_id,
    created_at: r.created.toISOString(),
  };
}

/**
 * The operations work queues (spec ch. 16, 21, 23; ADR-0014). A list shows what a case is about,
 * never who; opening a case shows the customer's data and is logged with the case. Each decision
 * is written by the queue's role, never on the staff member's own customer account, and its effect
 * is applied in the same transaction. Recovery approvals and dispute credits are two-person
 * requests: this service prepares and applies them for the requests service.
 */
@Injectable()
export class CasesService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly access: StaffAccessService,
    private readonly payments: AuthorizationService,
    private readonly accounts: AccountsService,
    private readonly organizations: OrganizationsService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly closures: ClosureService,
    private readonly rights: DataRightsService,
  ) {}

  // ---- queues ----

  async queue(userId: string, type: CaseType) {
    await this.me(this.pool, userId, READERS[type]);
    if (type === 'RISK_REVIEW') await this.pool.query('SELECT app.expire_review_orders()');
    const { rows } = await this.pool.query<QueueItem & { created: Date; customer: string }>(
      QUEUE_SQL[type],
    );
    return {
      case_type: type,
      items: rows.map(toItem),
    };
  }

  /**
   * Finds open cases by a case reference (DS-…) or an AURELIUS account number, never by a name.
   * The answer is the same list as a queue: nothing about the person until a case is opened.
   */
  async search(userId: string, query: string, correlationId: string | null) {
    const me = await this.me(this.pool, userId, [...new Set(Object.values(READERS).flat())]);
    const q = query.replace(/\s+/g, '').toUpperCase();
    const types = CASE_TYPES.filter((t) => READERS[t].some((r) => me.roles.includes(r)));
    let customer: string | null = null;
    let reference: string | null = null;
    if (/^(DS|RC|DR|SC)-[0-9A-Z]{10}$/.test(q)) reference = q;
    else if (isValidAccountNumber(q)) {
      const { rows } = await this.pool.query<{ user_id: string | null; org_owner: string | null }>(
        `SELECT pa.user_id, o.created_by_user_id AS org_owner
           FROM app.payment_accounts pa LEFT JOIN app.organizations o ON o.id = pa.organization_id
          WHERE pa.account_number = $1`,
        [q],
      );
      customer = rows[0]?.user_id ?? rows[0]?.org_owner ?? null;
      if (!customer) return { items: [] };
    } else {
      throw new ApiError('VALIDATION_FAILED', 'Search by case reference or account number', {
        fields: ['q'],
      });
    }
    await this.audit.record({
      actorUserId: userId,
      action: 'OPS_SEARCH',
      objectType: reference ? 'case_reference' : 'customer',
      objectId: reference ?? customer!,
      correlationId,
    });
    const items: QueueItem[] = [];
    for (const type of types) {
      const { rows } = await this.pool.query<QueueItem & { created: Date; customer: string }>(
        `SELECT * FROM (${QUEUE_SQL[type]}) q WHERE ($1::uuid IS NULL OR q.customer = $1)
           AND ($2::text IS NULL OR q.reference = $2)`,
        [customer, reference],
      );
      items.push(...rows.map(toItem));
    }
    return { items };
  }

  // ---- one case ----

  /** Opens a case: the customer's data for this case only, logged with the reason. */
  async open(userId: string, type: CaseType, caseId: string) {
    return inTransaction(this.pool, async (db) => {
      const me = await this.me(db, userId, READERS[type]);
      const c = await this.load(db, type, caseId, false);
      if (c.customer) {
        await this.access.open(db, {
          staffUserId: userId,
          subjectUserId: c.customer,
          caseType: type,
          caseId,
          purpose: me.roles.includes(DECIDER[type]) ? 'CASE_REVIEW' : 'AUDIT',
        });
      }
      return this.view(db, type, caseId, me);
    });
  }

  async decide(
    userId: string,
    type: CaseType,
    caseId: string,
    decision: Decision,
    note: string,
    correlationId: string | null,
  ) {
    if (!(DECISIONS[type] as readonly string[]).includes(decision)) {
      throw new ApiError('VALIDATION_FAILED', 'This decision does not apply to this case', {
        fields: ['decision'],
      });
    }
    if (type === 'RISK_REVIEW') await this.pool.query('SELECT app.expire_review_orders()');
    return inTransaction(this.pool, async (db) => {
      const me = await this.me(db, userId, [DECIDER[type]]);
      const c = await this.load(db, type, caseId, true);
      if (c.customer) {
        await this.access.open(db, {
          staffUserId: userId,
          subjectUserId: c.customer,
          caseType: type,
          caseId,
          purpose: 'CASE_DECISION',
        });
      }
      if (!c.open || (TAKEN.includes(type) && decision !== 'TAKE' && !isTaken(type, c.status))) {
        throw new ApiError('CONFLICT', 'This case is already decided', {
          reason: c.open ? 'CASE_NOT_TAKEN' : 'CASE_DECIDED',
        });
      }
      if (decision !== 'NOTE' && decision !== 'TAKE' && c.pendingRequest) {
        throw new ApiError('CONFLICT', 'A two-person request is pending on this case', {
          reason: 'REQUEST_PENDING',
        });
      }
      if (TAKEN.includes(type) && decision === 'TAKE' && c.status !== 'OPEN') {
        throw new ApiError('CONFLICT', 'This case is already taken', { reason: 'CASE_TAKEN' });
      }
      if (type === 'DISPUTE') await this.checkRestriction(db, c, decision);
      await db.query(
        `INSERT INTO app.ops_reviews (case_type, case_id, customer_user_id, decision, note, reviewed_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [type, caseId, c.customer, decision, note, userId],
      );
      const actor = { actorUserId: userId, correlationId };
      const outcome = await this.applyDecision(db, type, c, decision, note, actor);
      await this.audit.record(
        {
          ...actor,
          action: 'OPS_CASE_DECIDED',
          objectType: type.toLowerCase(),
          objectId: caseId,
          details: { decision, ...(outcome ? { outcome } : {}) },
        },
        db,
      );
      return { ...(await this.view(db, type, caseId, me)), ...(outcome ? { outcome } : {}) };
    });
  }

  private async applyDecision(
    db: Queryable,
    type: CaseType,
    c: LoadedCase,
    decision: Decision,
    note: string,
    actor: { actorUserId: string; correlationId: string | null },
  ): Promise<string | null> {
    if (type === 'RISK_REVIEW') {
      const order = c.row as unknown as OrderRow;
      if (decision === 'RELEASE') {
        await this.payments.releaseReview(db, order, actor);
        return null;
      }
      const done = await this.payments.captureReview(db, order, actor);
      return done.status === 'COMPLETED' ? 'COMPLETED' : `FAILED:${done.reason}`;
    }
    if (type === 'KYC') {
      const status = decision === 'APPROVE' ? 'VERIFIED' : 'REJECTED';
      await db.query('UPDATE app.payment_accounts SET kyc_status = $2 WHERE id = $1', [
        c.id,
        status,
      ]);
      if (status === 'VERIFIED') {
        await this.accounts.tryActivate(db, c.customer!, actor.correlationId);
      }
      await enqueueOutbox(db, {
        topic: status === 'VERIFIED' ? 'identity.verified' : 'identity.rejected',
        aggregateType: 'payment_account',
        aggregateId: c.id,
        dedupeKey: `${c.id}:kyc`,
        payload: { user_id: c.customer! },
      });
      return null;
    }
    if (type === 'KYB') {
      if (decision === 'APPROVE') {
        await db.query(`UPDATE app.organizations SET kyb_status = 'VERIFIED' WHERE id = $1`, [
          c.id,
        ]);
        await this.organizations.activate(db, c.id, actor.actorUserId, actor.correlationId);
      } else {
        await db.query(
          `UPDATE app.organizations SET kyb_status = 'REJECTED', status = 'REJECTED' WHERE id = $1`,
          [c.id],
        );
      }
      await enqueueOutbox(db, {
        topic: decision === 'APPROVE' ? 'organization.verified' : 'organization.rejected',
        aggregateType: 'organization',
        aggregateId: c.id,
        dedupeKey: `${c.id}:kyb`,
        payload: { organization_id: c.id, user_id: c.customer! },
      });
      return null;
    }
    if (type === 'RECOVERY') {
      await db.query(
        `UPDATE app.recovery_cases SET status = 'REJECTED', decided_at = now() WHERE id = $1`,
        [c.id],
      );
      return null;
    }
    if (type === 'CLOSURE') {
      const r = c.row as unknown as Parameters<ClosureService['close']>[1];
      if (decision === 'CLOSE') await this.closures.close(db, r, actor);
      else await this.closures.reject(db, r, actor);
      return null;
    }
    if (type === 'DATA_RIGHTS') {
      const r = c.row as unknown as Parameters<DataRightsService['decide']>[1];
      await this.rights.decide(db, r, decision as 'ANSWER' | 'REJECT', note);
      return null;
    }
    if (type === 'RECONCILIATION') {
      // A note is the review itself; taking assigns the item.
      if (decision === 'TAKE') {
        await db.query(
          `UPDATE app.reconciliation_items SET status = 'UNDER_REVIEW', assigned_to = $2, updated_at = now()
            WHERE id = $1`,
          [c.id, actor.actorUserId],
        );
      }
      return null;
    }
    if (type === 'SUPPORT') {
      await this.applySupport(db, c, decision, note, actor);
      return null;
    }
    // DISPUTE
    if (decision === 'LIFT_RESTRICTION') {
      await this.liftRestriction(db, c, actor);
      return 'RESTRICTION_LIFTED';
    }
    if (decision === 'TAKE') {
      await db.query(
        `UPDATE app.disputes SET status = 'UNDER_REVIEW', assigned_to = $2, updated_at = now()
          WHERE id = $1`,
        [c.id, actor.actorUserId],
      );
    } else if (decision === 'NOTE') {
      await db.query(
        `INSERT INTO app.dispute_evidence (dispute_id, added_by_user_id, kind, content)
         VALUES ($1, $2, 'NOTE', $3)`,
        [c.id, actor.actorUserId, note],
      );
    } else {
      await db.query(
        `UPDATE app.disputes
            SET status = $2, resolution = $3, decided_at = now(), updated_at = now()
          WHERE id = $1`,
        [
          c.id,
          decision === 'REJECT' ? 'REJECTED' : 'RESOLVED',
          decision === 'REJECT' ? null : 'NO_CREDIT',
        ],
      );
      await enqueueOutbox(db, {
        topic: 'dispute.decided',
        aggregateType: 'dispute',
        aggregateId: c.id,
        dedupeKey: `${c.id}:decided`,
        payload: { dispute_id: c.id, user_id: c.customer! },
      });
    }
    return null;
  }

  // ---- support cases (ADR-0023) ----

  private async applySupport(
    db: Queryable,
    c: LoadedCase,
    decision: Decision,
    note: string,
    actor: { actorUserId: string; correlationId: string | null },
  ) {
    if (decision === 'TAKE') {
      await db.query(
        `UPDATE app.support_cases SET status = 'IN_PROGRESS', assigned_to = $2, updated_at = now()
          WHERE id = $1`,
        [c.id, actor.actorUserId],
      );
      return;
    }
    if (decision === 'REPLY') {
      await db.query(
        `INSERT INTO app.support_messages (case_id, author_user_id, from_staff, body)
         VALUES ($1, $2, true, $3)`,
        [c.id, actor.actorUserId, note],
      );
      await db.query(
        `UPDATE app.support_cases SET status = 'ANSWERED', updated_at = now() WHERE id = $1`,
        [c.id],
      );
    } else {
      await db.query(
        `UPDATE app.support_cases SET status = 'CLOSED', closed_at = now(), updated_at = now()
          WHERE id = $1`,
        [c.id],
      );
    }
    await enqueueOutbox(db, {
      topic: decision === 'REPLY' ? 'support.answered' : 'support.closed',
      aggregateType: 'support_case',
      aggregateId: c.id,
      dedupeKey: `${c.id}:${decision}:${randomUUID()}`,
      payload: { support_case_id: c.id, user_id: c.customer! },
    });
  }

  // ---- account compromised (ADR-0022) ----

  /** The customer's own accounts that this case restricted and that are still restricted. */
  private async restrictedBy(db: Queryable, c: LoadedCase): Promise<string[]> {
    const row = c.row as { category?: string; reference?: string };
    if (row.category !== 'ACCOUNT_COMPROMISED' || !c.customer) return [];
    const { rows } = await db.query<{ id: string }>(
      `SELECT pa.id FROM app.payment_accounts pa
        WHERE pa.user_id = $1 AND pa.organization_id IS NULL AND pa.status = 'RESTRICTED'
          AND (SELECT h.reason FROM app.account_status_history h
                WHERE h.payment_account_id = pa.id ORDER BY h.id DESC LIMIT 1) = $2`,
      [c.customer, restrictionReason(row.reference!)],
    );
    return rows.map((r) => r.id);
  }

  /**
   * A compromised case is decided only once the restriction it set is lifted, so a closed case
   * never leaves an account restricted with nobody in charge. Lifting needs a restriction.
   */
  private async checkRestriction(db: Queryable, c: LoadedCase, decision: string) {
    if (decision === 'TAKE' || decision === 'NOTE') return;
    const restricted = await this.restrictedBy(db, c);
    if (decision === 'LIFT_RESTRICTION' && !restricted.length) {
      throw new ApiError('CONFLICT', 'No restriction to lift on this case', {
        reason: 'NOT_RESTRICTED',
      });
    }
    if (decision !== 'LIFT_RESTRICTION' && restricted.length) {
      throw new ApiError('CONFLICT', 'Lift the restriction of the account first', {
        reason: 'RESTRICTION_ACTIVE',
      });
    }
  }

  /** Support gives the customer their debits back; the database checks the decision exists. */
  private async liftRestriction(
    db: Queryable,
    c: LoadedCase,
    actor: { actorUserId: string; correlationId: string | null },
  ) {
    for (const accountId of await this.restrictedBy(db, c)) {
      await db.query(`UPDATE app.payment_accounts SET status = 'ACTIVE' WHERE id = $1`, [
        accountId,
      ]);
      await db.query(
        `INSERT INTO app.account_status_history (payment_account_id, from_status, to_status, reason, actor_user_id)
         VALUES ($1, 'RESTRICTED', 'ACTIVE', 'RESTRICTION_LIFTED_BY_SUPPORT', $2)`,
        [accountId, actor.actorUserId],
      );
    }
    await enqueueOutbox(db, {
      topic: 'account.restriction_lifted',
      aggregateType: 'dispute',
      aggregateId: c.id,
      dedupeKey: `${c.id}:lifted`,
      payload: { dispute_id: c.id, user_id: c.customer! },
    });
  }

  // ---- two-person requests about a case (called by the requests service) ----

  /** Checks a recovery approval or a dispute credit before it is requested. */
  async prepareRequest(
    db: Queryable,
    userId: string,
    input: CaseRequestInput,
  ): Promise<{ caseId: string; customerUserId: string; payload: Record<string, unknown> }> {
    const type: CaseType = input.kind === 'RECOVERY_APPROVAL' ? 'RECOVERY' : 'DISPUTE';
    const caseId = input.kind === 'RECOVERY_APPROVAL' ? input.recovery_case_id : input.dispute_id;
    const c = await this.load(db, type, caseId, true);
    if (!c.open || (type === 'DISPUTE' && c.status !== 'UNDER_REVIEW')) {
      throw new ApiError('CONFLICT', 'This case cannot be decided now', {
        reason: c.open ? 'CASE_NOT_TAKEN' : 'CASE_DECIDED',
      });
    }
    if (!c.customer) {
      // A recovery for a number that matches no active customer can only be rejected.
      throw new ApiError('CONFLICT', 'No customer to recover', { reason: 'CUSTOMER_NOT_FOUND' });
    }
    await this.access.open(db, {
      staffUserId: userId,
      subjectUserId: c.customer,
      caseType: type,
      caseId,
      purpose: 'CASE_REQUEST',
    });
    if (input.kind === 'RECOVERY_APPROVAL') {
      return { caseId, customerUserId: c.customer, payload: {} };
    }
    await this.checkRestriction(db, c, 'DISPUTE_CREDIT');
    if (!/^[1-9][0-9]{0,15}$/.test(input.amount_minor)) {
      throw new ApiError('VALIDATION_FAILED', 'Invalid amount', { fields: ['amount_minor'] });
    }
    const amount = BigInt(input.amount_minor);
    if (c.maxCredit === null || amount > c.maxCredit) {
      throw new ApiError('VALIDATION_FAILED', 'At most the amount in dispute', {
        reason: 'CREDIT_TOO_HIGH',
        max_credit_minor: c.maxCredit?.toString() ?? '0',
      });
    }
    await this.creditAccount(db, c);
    return {
      caseId,
      customerUserId: c.customer,
      payload: { amount_minor: amount.toString(), currency: c.currency },
    };
  }

  /** The effect of an approved recovery or credit, in the approval's transaction. */
  async applyRequest(db: Queryable, r: CaseRequestRow): Promise<Record<string, unknown>> {
    const type: CaseType = r.kind === 'RECOVERY_APPROVAL' ? 'RECOVERY' : 'DISPUTE';
    const c = await this.load(db, type, r.case_id!, true);
    if (!c.open || (type === 'DISPUTE' && c.status !== 'UNDER_REVIEW')) {
      throw new ApiError('CONFLICT', 'This case is already decided', { reason: 'CASE_DECIDED' });
    }
    if (type === 'RECOVERY') {
      await db.query(
        `UPDATE app.recovery_cases SET status = 'APPROVED', approved_by_request = $2, decided_at = now()
          WHERE id = $1`,
        [c.id, r.id],
      );
      // The customer collects the recovery token with their case secret (never shown to staff).
      return { recovery_case_id: c.id };
    }
    const amount = BigInt(r.payload['amount_minor'] as string);
    const account = await this.creditAccount(db, c);
    const losses = await this.ledger.systemAccount(
      {
        legalEntity: account.legal_entity,
        currency: account.currency,
        family: 'LOSSES_AND_RETURNS',
        code: 'LOSSES_AND_RETURNS:DISPUTE_CREDIT',
      },
      db,
    );
    const posted = await this.ledger.post(
      {
        reference: `dispute-credit:${c.id}`,
        legalEntity: account.legal_entity,
        currency: account.currency,
        businessDate: await businessDate(db),
        originOrderRef: c.id,
        lines: [
          { accountId: losses, side: 'DEBIT', amountMinor: amount, businessRef: 'DISPUTE_CREDIT' },
          {
            accountId: account.ledger_account_id,
            side: 'CREDIT',
            amountMinor: amount,
            businessRef: 'DISPUTE_CREDIT',
          },
        ],
      },
      db,
    );
    await db.query(
      `UPDATE app.disputes
          SET status = 'RESOLVED', resolution = 'CREDITED', decided_at = now(), updated_at = now(),
              credit_request_id = $2, credit_minor = $3, credit_transaction_id = $4
        WHERE id = $1`,
      [c.id, r.id, amount.toString(), posted.transactionId],
    );
    await enqueueOutbox(db, {
      topic: 'dispute.credited',
      aggregateType: 'dispute',
      aggregateId: c.id,
      dedupeKey: `${c.id}:credited`,
      payload: { dispute_id: c.id, user_id: c.customer! },
    });
    return { transaction_id: posted.transactionId, amount_minor: amount.toString() };
  }

  // ---- reads ----

  private async me(db: Queryable, userId: string, roles: readonly StaffRole[]): Promise<Me> {
    const { rows } = await db.query<{ role: StaffRole }>(
      `SELECT g.role FROM app.staff_role_grants g JOIN app.staff_members m ON m.user_id = g.staff_user_id
        WHERE g.staff_user_id = $1 AND g.revoked_at IS NULL AND m.status = 'ACTIVE'`,
      [userId],
    );
    const mine = rows.map((r) => r.role);
    if (!mine.some((r) => roles.includes(r))) {
      throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    }
    return { userId, roles: mine };
  }

  /** The customer account a dispute credit goes to: the operation's, or the person's own. */
  private async creditAccount(db: Queryable, c: LoadedCase) {
    const { rows } = await db.query<{
      ledger_account_id: string;
      legal_entity: string;
      currency: string;
    }>(
      `SELECT pa.ledger_account_id, pa.legal_entity, pa.currency FROM app.payment_accounts pa
        WHERE pa.ledger_account_id IS NOT NULL AND pa.status IN ('ACTIVE', 'RESTRICTED')
          AND (pa.id = $1 OR ($1::uuid IS NULL AND pa.user_id = $2 AND pa.organization_id IS NULL))
        ORDER BY pa.created_at LIMIT 1`,
      [c.creditAccountId, c.customer],
    );
    if (!rows[0] || rows[0].currency !== c.currency) {
      throw new ApiError('CONFLICT', 'The customer account cannot be credited', {
        reason: 'ACCOUNT_UNAVAILABLE',
      });
    }
    return rows[0];
  }

  private async load(db: Queryable, type: CaseType, id: string, lock: boolean) {
    const forUpdate = lock ? ' FOR UPDATE' : '';
    const pending = await db.query<{ id: string }>(
      `SELECT id FROM app.ops_requests WHERE case_id = $1 AND status = 'PENDING' LIMIT 1`,
      [id],
    );
    const base = { id, pendingRequest: pending.rows[0]?.id ?? null };
    if (type === 'RISK_REVIEW') {
      const { rows } = await db.query<OrderRow & { status: string }>(
        `SELECT * FROM app.payment_orders WHERE id = $1 AND risk_outcome = 'REVIEW'${forUpdate}`,
        [id],
      );
      const o = rows[0];
      if (!o) throw new ApiError('NOT_FOUND', 'Not found');
      return {
        ...base,
        row: o as unknown as Record<string, unknown>,
        customer: o.user_id,
        status: o.status,
        open: o.status === 'AWAITING_REVIEW',
        maxCredit: null,
        currency: null,
        creditAccountId: null,
      };
    }
    if (type === 'RECOVERY') {
      const { rows } = await db.query<{ user_id: string | null; status: string }>(
        `SELECT user_id, status FROM app.recovery_cases
          WHERE id = $1 AND method = 'IDENTITY_REVIEW'${forUpdate}`,
        [id],
      );
      const r = rows[0];
      if (!r) throw new ApiError('NOT_FOUND', 'Not found');
      return {
        ...base,
        row: r,
        customer: r.user_id,
        status: r.status,
        open: r.status === 'REVIEW_REQUIRED',
        maxCredit: null,
        currency: null,
        creditAccountId: null,
      };
    }
    if (type === 'KYC') {
      const { rows } = await db.query<{ user_id: string; kyc_status: string }>(
        `SELECT user_id, kyc_status FROM app.payment_accounts
          WHERE id = $1 AND user_id IS NOT NULL AND kyc_status IN ('PENDING', 'VERIFIED', 'REJECTED')${forUpdate}`,
        [id],
      );
      const r = rows[0];
      if (!r) throw new ApiError('NOT_FOUND', 'Not found');
      return {
        ...base,
        row: r,
        customer: r.user_id,
        status: r.kyc_status,
        open: r.kyc_status === 'PENDING',
        maxCredit: null,
        currency: null,
        creditAccountId: null,
      };
    }
    if (type === 'KYB') {
      const { rows } = await db.query<{ created_by_user_id: string; kyb_status: string }>(
        `SELECT created_by_user_id, kyb_status FROM app.organizations WHERE id = $1${forUpdate}`,
        [id],
      );
      const r = rows[0];
      if (!r) throw new ApiError('NOT_FOUND', 'Not found');
      return {
        ...base,
        row: r,
        customer: r.created_by_user_id,
        status: r.kyb_status,
        open: r.kyb_status === 'PENDING',
        maxCredit: null,
        currency: null,
        creditAccountId: null,
      };
    }
    if (type === 'CLOSURE') {
      const r = await this.closures.loadRequest(db, id, lock);
      if (!r) throw new ApiError('NOT_FOUND', 'Not found');
      return {
        ...base,
        row: r as unknown as Record<string, unknown>,
        customer: r.user_id,
        status: r.status,
        open: r.status === 'REQUESTED',
        maxCredit: null,
        currency: null,
        creditAccountId: null,
      };
    }
    if (type === 'DATA_RIGHTS') {
      const r = await this.rights.load(db, id, lock);
      if (!r) throw new ApiError('NOT_FOUND', 'Not found');
      return {
        ...base,
        row: r as unknown as Record<string, unknown>,
        customer: r.user_id,
        status: r.status,
        open: r.status === 'OPEN',
        maxCredit: null,
        currency: null,
        creditAccountId: null,
      };
    }
    if (type === 'SUPPORT') {
      const { rows } = await db.query<{ customer_user_id: string; status: string }>(
        `SELECT customer_user_id, status FROM app.support_cases WHERE id = $1${forUpdate}`,
        [id],
      );
      const r = rows[0];
      if (!r) throw new ApiError('NOT_FOUND', 'Not found');
      return {
        ...base,
        row: r,
        customer: r.customer_user_id,
        status: r.status,
        open: r.status !== 'CLOSED',
        maxCredit: null,
        currency: null,
        creditAccountId: null,
      };
    }
    if (type === 'RECONCILIATION') {
      const { rows } = await db.query<{ status: string; currency: string }>(
        `SELECT status, currency FROM app.reconciliation_items WHERE id = $1${forUpdate}`,
        [id],
      );
      const r = rows[0];
      if (!r) throw new ApiError('NOT_FOUND', 'Not found');
      return {
        ...base,
        row: r,
        customer: null,
        status: r.status,
        open: r.status !== 'RESOLVED',
        maxCredit: null,
        currency: r.currency,
        creditAccountId: null,
      };
    }
    const { rows } = await db.query<{
      customer_user_id: string;
      status: string;
      amount_minor: string | null;
      currency: string | null;
      op_amount: string | null;
      op_currency: string | null;
      op_account: string | null;
      category: string;
      reference: string;
    }>(
      `SELECT d.customer_user_id, d.status, d.amount_minor, d.currency, d.category, d.reference,
              c.principal_minor AS op_amount, c.currency AS op_currency,
              coalesce(c.customer_account_id, o.payer_account_id) AS op_account
         FROM app.disputes d LEFT JOIN app.cash_operations c ON c.id = d.cash_operation_id
         LEFT JOIN app.payment_orders o ON o.id = d.payment_order_id
        WHERE d.id = $1${lock ? ' FOR UPDATE OF d' : ''}`,
      [id],
    );
    const r = rows[0];
    if (!r) throw new ApiError('NOT_FOUND', 'Not found');
    const max = r.amount_minor ?? r.op_amount;
    return {
      ...base,
      row: r,
      customer: r.customer_user_id,
      status: r.status,
      open: r.status === 'OPEN' || r.status === 'UNDER_REVIEW',
      maxCredit: max ? BigInt(max) : null,
      currency: r.currency ?? r.op_currency,
      creditAccountId: r.op_account,
    };
  }

  /** What a staff member sees once the case is opened (already logged by the caller). */
  private async view(db: Queryable, type: CaseType, id: string, me: Me) {
    const c = await this.load(db, type, id, false);
    const decisions = await db.query<{
      decision: string;
      note: string;
      at: Date;
      display_name: string;
      reviewed_by: string;
    }>(
      `SELECT r.decision, r.note, r.at, m.display_name, r.reviewed_by
         FROM app.ops_reviews r JOIN app.staff_members m ON m.user_id = r.reviewed_by
        WHERE r.case_type = $1 AND r.case_id = $2 ORDER BY r.at`,
      [type, id],
    );
    const own = await db.query<{ own: boolean }>(
      // A case with no customer (an unknown account, a ledger item) is nobody's own account.
      `SELECT $2::uuid IS NOT NULL AND customer_user_id = $2::uuid AS own FROM app.staff_members
        WHERE user_id = $1`,
      [me.userId, c.customer],
    );
    const decider = me.roles.includes(DECIDER[type]) && own.rows[0]?.own !== true;
    const allowed: string[] = [];
    if (decider && c.open) {
      if (type === 'RECONCILIATION') {
        allowed.push(c.status === 'OPEN' ? 'TAKE' : 'NOTE');
      } else if (type === 'SUPPORT') {
        allowed.push(...(c.status === 'OPEN' ? ['TAKE'] : ['REPLY', 'CLOSE']));
      } else if (type === 'DISPUTE') {
        if (c.status === 'OPEN') allowed.push('TAKE');
        else {
          const restricted = await this.restrictedBy(db, c);
          allowed.push('NOTE');
          if (restricted.length) allowed.push('LIFT_RESTRICTION');
          else if (!c.pendingRequest) allowed.push('REJECT', 'CLOSE_NO_CREDIT');
        }
      } else if (!c.pendingRequest) {
        allowed.push(...DECISIONS[type]);
      }
    }
    const requestKind =
      type === 'RECOVERY'
        ? 'RECOVERY_APPROVAL'
        : type === 'RECONCILIATION'
          ? 'ADJUSTMENT'
          : 'DISPUTE_CREDIT';
    const canRequest =
      type === 'RECONCILIATION'
        ? me.roles.includes('FINANCE') && c.status === 'UNDER_REVIEW' && !c.pendingRequest
        : (type === 'RECOVERY' || type === 'DISPUTE') &&
          me.roles.includes('SUPPORT') &&
          own.rows[0]?.own !== true &&
          c.open &&
          !c.pendingRequest &&
          !!c.customer &&
          (type === 'RECOVERY' || c.status === 'UNDER_REVIEW');
    return {
      case_type: type,
      case_id: id,
      status: c.status,
      open: c.open,
      details: await this.details(db, type, id),
      decisions: decisions.rows.map((d) => ({
        decision: d.decision,
        note: d.note,
        at: d.at.toISOString(),
        by: {
          staff_user_id: d.reviewed_by,
          display_name: d.display_name,
          is_me: d.reviewed_by === me.userId,
        },
      })),
      pending_request_id: c.pendingRequest,
      allowed_decisions: allowed,
      can_request: canRequest ? requestKind : null,
      max_credit_minor: type === 'DISPUTE' ? (c.maxCredit?.toString() ?? null) : null,
      simulation: true,
    };
  }

  /** The customer's data for this case only (data minimization, spec ch. 21). */
  private async details(
    db: Queryable,
    type: CaseType,
    id: string,
  ): Promise<Record<string, unknown>> {
    if (type === 'SUPPORT') return this.supportDetails(db, id);
    if (type === 'RISK_REVIEW') {
      const { rows } = await db.query<{
        operation_type: string;
        currency: string;
        principal_minor: string;
        fee_minor: string;
        tax_total_minor: string;
        total_debit_minor: string;
        payer_number: string | null;
        payee_number: string | null;
        payee_given: string | null;
        payee_family: string | null;
        payee_org: string | null;
        reasons: string[] | null;
        hold_expires_at: Date | null;
        created_at: Date;
      }>(
        `SELECT q.operation_type, o.currency, o.principal_minor, o.fee_minor, o.tax_total_minor,
                o.total_debit_minor, pa.account_number AS payer_number, pb.account_number AS payee_number,
                pp.given_name AS payee_given, pp.family_name AS payee_family,
                coalesce(org.trade_name, org.legal_name) AS payee_org,
                (SELECT reasons FROM app.risk_decisions WHERE order_id = o.id ORDER BY at DESC LIMIT 1) AS reasons,
                h.expires_at AS hold_expires_at, o.created_at
           FROM app.payment_orders o
           JOIN app.payment_quotes q ON q.id = o.quote_id
           JOIN app.payment_accounts pa ON pa.id = o.payer_account_id
           JOIN app.payment_accounts pb ON pb.id = o.payee_account_id
           LEFT JOIN app.person_profiles pp ON pp.user_id = pb.user_id
           LEFT JOIN app.organizations org ON org.id = pb.organization_id
           LEFT JOIN ledger.funds_holds h ON h.id = o.hold_id
          WHERE o.id = $1`,
        [id],
      );
      const r = rows[0]!;
      return {
        operation_type: r.operation_type,
        currency: r.currency,
        principal_minor: String(r.principal_minor),
        fee_minor: String(r.fee_minor),
        tax_total_minor: String(r.tax_total_minor),
        total_debit_minor: String(r.total_debit_minor),
        payer_account_number: r.payer_number,
        payee_account_number: r.payee_number,
        payee_name:
          r.payee_org ?? (r.payee_given ? displayName(r.payee_given, r.payee_family!) : null),
        risk_reasons: r.reasons ?? [],
        hold_expires_at: iso(r.hold_expires_at),
        created_at: r.created_at.toISOString(),
      };
    }
    if (type === 'RECOVERY' || type === 'KYC') {
      const { rows } = await db.query<{
        user_id: string | null;
        evidence_note: string | null;
        created_at: Date;
      }>(
        type === 'RECOVERY'
          ? 'SELECT user_id, evidence_note, created_at FROM app.recovery_cases WHERE id = $1'
          : 'SELECT user_id, NULL AS evidence_note, created_at FROM app.payment_accounts WHERE id = $1',
        [id],
      );
      const r = rows[0]!;
      const person = r.user_id ? await this.person(db, r.user_id) : null;
      return {
        known_customer: !!r.user_id,
        ...(type === 'RECOVERY' ? { evidence_note: r.evidence_note } : {}),
        person,
        created_at: r.created_at.toISOString(),
      };
    }
    if (type === 'CLOSURE') {
      const { rows } = await db.query<{
        user_id: string;
        payment_account_id: string;
        reason: string | null;
        created_at: Date;
      }>(
        'SELECT user_id, payment_account_id, reason, created_at FROM app.account_closure_requests WHERE id = $1',
        [id],
      );
      const r = rows[0]!;
      const balance = await db.query<{ posted: string; held: string }>(
        `SELECT b.posted_minor::text AS posted, b.held_minor::text AS held
           FROM app.payment_accounts pa JOIN ledger.account_balances b ON b.account_id = pa.ledger_account_id
          WHERE pa.id = $1`,
        [r.payment_account_id],
      );
      return {
        person: await this.person(db, r.user_id),
        reason: r.reason,
        // The database refuses to close an account that is not empty; shown here for the reviewer.
        posted_minor: balance.rows[0]?.posted ?? null,
        held_minor: balance.rows[0]?.held ?? null,
        created_at: r.created_at.toISOString(),
      };
    }
    if (type === 'DATA_RIGHTS') {
      const r = (await this.rights.load(db, id, false))!;
      return {
        reference: r.reference,
        kind: r.kind,
        details: r.details,
        answer: r.answer,
        person: await this.person(db, r.user_id),
        created_at: r.created_at.toISOString(),
      };
    }
    if (type === 'RECONCILIATION') {
      const { rows } = await db.query<{
        reference: string;
        source: string;
        kind: string;
        currency: string;
        difference_minor: string;
        description: string;
        details: Record<string, unknown>;
        account_code: string | null;
        account_family: string | null;
        account_number: string | null;
        business_date: string | null;
        opened_by: string | null;
        assigned: string | null;
        due_at: Date;
        resolution: string | null;
        adjustment_transaction_id: string | null;
        resolved_at: Date | null;
        created_at: Date;
      }>(
        `SELECT i.reference, i.source, i.kind, i.currency, i.difference_minor::text, i.description,
                i.details, a.code AS account_code, a.family::text AS account_family,
                pa.account_number, r.business_date::text, o.display_name AS opened_by,
                m.display_name AS assigned, i.due_at, i.resolution, i.adjustment_transaction_id,
                i.resolved_at, i.created_at
           FROM app.reconciliation_items i
           LEFT JOIN ledger.ledger_accounts a ON a.id = i.ledger_account_id
           LEFT JOIN app.payment_accounts pa ON pa.ledger_account_id = i.ledger_account_id
           LEFT JOIN app.ledger_check_runs r ON r.id = i.check_run_id
           LEFT JOIN app.staff_members o ON o.user_id = i.opened_by
           LEFT JOIN app.staff_members m ON m.user_id = i.assigned_to
          WHERE i.id = $1`,
        [id],
      );
      const r = rows[0]!;
      return {
        reference: r.reference,
        kind: r.kind,
        source: r.source,
        currency: r.currency,
        difference_minor: r.difference_minor,
        description: r.description,
        // Only codes and totals: an account number, never a name.
        account: r.account_code
          ? { family: r.account_family, code: r.account_code, account_number: r.account_number }
          : null,
        check_business_date: r.business_date,
        findings: r.details,
        opened_by: r.opened_by,
        assigned_to: r.assigned,
        due_at: r.due_at.toISOString(),
        resolution: r.resolution,
        adjustment_transaction_id: r.adjustment_transaction_id,
        resolved_at: iso(r.resolved_at),
        created_at: r.created_at.toISOString(),
      };
    }
    if (type === 'KYB') {
      const { rows } = await db.query<{
        legal_name: string;
        trade_name: string | null;
        registration_number: string;
        country: string;
        address: string;
        created_by_user_id: string;
        created_at: Date;
      }>(
        `SELECT legal_name, trade_name, registration_number, country, address, created_by_user_id,
                created_at FROM app.organizations WHERE id = $1`,
        [id],
      );
      const r = rows[0]!;
      const owner = await this.person(db, r.created_by_user_id);
      return {
        legal_name: r.legal_name,
        trade_name: r.trade_name,
        registration_number: r.registration_number,
        country: r.country,
        address: r.address,
        owner: owner
          ? { display_name: owner.display_name, account_number: owner.account_number }
          : null,
        created_at: r.created_at.toISOString(),
      };
    }
    const { rows } = await db.query<{
      reference: string;
      category: string;
      description: string;
      currency: string | null;
      amount_minor: string | null;
      occurred_at: Date | null;
      receipt_reference: string | null;
      opened_via: string;
      created_at: Date;
      op_kind: string | null;
      op_status: string | null;
      op_amount: string | null;
      op_reference: string | null;
      point_name: string | null;
      assigned_name: string | null;
      resolution: string | null;
      credit_minor: string | null;
      customer_user_id: string;
      order_id: string | null;
      order_type: string | null;
      order_principal: string | null;
      order_fee: string | null;
      order_tax: string | null;
      order_total: string | null;
      order_completed_at: Date | null;
      payee_number: string | null;
    }>(
      `SELECT d.reference, d.category, d.description, d.currency, d.amount_minor, d.occurred_at,
              d.receipt_reference, d.opened_via, d.created_at, c.kind AS op_kind, c.status AS op_status,
              c.principal_minor AS op_amount, c.receipt_number AS op_reference, l.name AS point_name,
              m.display_name AS assigned_name, d.resolution, d.credit_minor, d.customer_user_id,
              o.id AS order_id, o.operation_type AS order_type, o.principal_minor AS order_principal,
              o.fee_minor AS order_fee, o.tax_total_minor AS order_tax,
              o.total_debit_minor AS order_total, o.completed_at AS order_completed_at,
              pe.account_number AS payee_number
         FROM app.disputes d
         LEFT JOIN app.cash_operations c ON c.id = d.cash_operation_id
         LEFT JOIN app.payment_orders o ON o.id = d.payment_order_id
         LEFT JOIN app.payment_accounts pe ON pe.id = o.payee_account_id
         LEFT JOIN app.merchant_locations l ON l.id = coalesce(d.agent_point_id, c.location_id)
         LEFT JOIN app.staff_members m ON m.user_id = d.assigned_to
        WHERE d.id = $1`,
      [id],
    );
    const r = rows[0]!;
    const evidence = await db.query<{
      kind: string;
      content: string;
      created_at: Date;
      staff: boolean;
    }>(
      `SELECT e.kind, e.content, e.created_at,
              EXISTS (SELECT 1 FROM app.staff_members s WHERE s.user_id = e.added_by_user_id) AS staff
         FROM app.dispute_evidence e WHERE e.dispute_id = $1 ORDER BY e.created_at`,
      [id],
    );
    const person = await this.person(db, r.customer_user_id);
    return {
      reference: r.reference,
      category: r.category,
      description: r.description,
      currency: r.currency,
      amount_minor: r.amount_minor === null ? null : String(r.amount_minor),
      occurred_at: iso(r.occurred_at),
      receipt_reference: r.receipt_reference,
      opened_via: r.opened_via,
      operation: r.op_kind
        ? {
            kind: r.op_kind,
            status: r.op_status,
            amount_minor: String(r.op_amount),
            reference: r.op_reference,
          }
        : null,
      // The order in dispute: what was paid, to which account number, with which fees and taxes.
      payment: r.order_id
        ? {
            order_id: r.order_id,
            operation_type: r.order_type,
            principal_minor: String(r.order_principal),
            fee_minor: String(r.order_fee),
            tax_total_minor: String(r.order_tax),
            total_debit_minor: String(r.order_total),
            payee_account_number: r.payee_number,
            completed_at: iso(r.order_completed_at),
          }
        : null,
      account_restricted:
        (await this.restrictedBy(db, await this.load(db, 'DISPUTE', id, false))).length > 0,
      agent_point: r.point_name,
      assigned_to: r.assigned_name,
      resolution: r.resolution,
      credit_minor: r.credit_minor === null ? null : String(r.credit_minor),
      customer: person
        ? { display_name: person.display_name, account_number: person.account_number }
        : null,
      evidence: evidence.rows.map((e) => ({
        kind: e.kind,
        content: e.content,
        by_staff: e.staff,
        at: e.created_at.toISOString(),
      })),
      created_at: r.created_at.toISOString(),
    };
  }

  /**
   * A support case: the messages and the one operation it is about (amounts, status, dates and
   * references), never the customer's other activity (spec ch. 23: a targeted question).
   */
  private async supportDetails(db: Queryable, id: string): Promise<Record<string, unknown>> {
    const { rows } = await db.query<{
      reference: string;
      subject_kind: string;
      subject_id: string | null;
      topic: string;
      created_at: Date;
      customer_user_id: string;
      assigned_name: string | null;
    }>(
      `SELECT s.reference, s.subject_kind, s.subject_id, s.topic, s.created_at, s.customer_user_id,
              m.display_name AS assigned_name
         FROM app.support_cases s LEFT JOIN app.staff_members m ON m.user_id = s.assigned_to
        WHERE s.id = $1`,
      [id],
    );
    const r = rows[0]!;
    const subjectSql: Record<string, string> = {
      PAYMENT: `SELECT o.operation_type, o.status, o.currency, o.principal_minor::text,
                       o.fee_minor::text, o.tax_total_minor::text, o.total_debit_minor::text,
                       (pa.user_id = $2) AS sent_by_customer, o.created_at, o.completed_at
                  FROM app.payment_orders o JOIN app.payment_accounts pa ON pa.id = o.payer_account_id
                 WHERE o.id = $1`,
      REFUND: `SELECT r.status, r.currency, r.principal_minor::text, r.created_at, r.completed_at
                 FROM app.refund_orders r WHERE r.id = $1 AND $2::uuid IS NOT NULL`,
      CASH_DEPOSIT: `SELECT c.kind, c.status, c.currency, c.principal_minor::text, c.receipt_number,
                            c.created_at, c.completed_at
                       FROM app.cash_operations c WHERE c.id = $1 AND $2::uuid IS NOT NULL`,
      SALARY: `SELECT i.status, i.currency, i.net_minor::text, i.period, i.paid_at
                 FROM app.payroll_items i WHERE i.id = $1 AND $2::uuid IS NOT NULL`,
    };
    subjectSql['CASH_WITHDRAWAL'] = subjectSql['CASH_DEPOSIT']!;
    const subject: Record<string, unknown> | null =
      r.subject_id && subjectSql[r.subject_kind]
        ? ((
            await db.query<Record<string, unknown>>(subjectSql[r.subject_kind]!, [
              r.subject_id,
              r.customer_user_id,
            ])
          ).rows[0] ?? null)
        : null;
    const messages = await db.query<{ from_staff: boolean; body: string; created_at: Date }>(
      `SELECT from_staff, body, created_at FROM app.support_messages
        WHERE case_id = $1 ORDER BY created_at, id`,
      [id],
    );
    const person = await this.person(db, r.customer_user_id);
    const iso2 = (v: unknown) => (v instanceof Date ? v.toISOString() : v);
    return {
      reference: r.reference,
      topic: r.topic,
      subject_kind: r.subject_kind,
      subject_id: r.subject_id,
      subject: subject
        ? Object.fromEntries(Object.entries(subject).map(([k, v]) => [k, iso2(v)]))
        : null,
      currency: (subject as { currency?: string } | null)?.currency ?? null,
      assigned_to: r.assigned_name,
      customer: person
        ? { display_name: person.display_name, account_number: person.account_number }
        : null,
      messages: messages.rows.map((m) => ({
        by_staff: m.from_staff,
        body: m.body,
        at: m.created_at.toISOString(),
      })),
      created_at: r.created_at.toISOString(),
    };
  }

  /** Identity data for a review: names, birth date, document type and last 4 only. */
  private async person(db: Queryable, userId: string) {
    const { rows } = await db.query<{
      given_name: string;
      family_name: string;
      birth_date: Date | string;
      document_type: string;
      document_last4: string;
      account_number: string | null;
      account_status: string | null;
    }>(
      `SELECT p.given_name, p.family_name, p.birth_date::text AS birth_date, p.document_type,
              p.document_last4, pa.account_number, pa.status AS account_status
         FROM app.person_profiles p
         LEFT JOIN app.payment_accounts pa ON pa.user_id = p.user_id AND pa.organization_id IS NULL
        WHERE p.user_id = $1 ORDER BY pa.created_at LIMIT 1`,
      [userId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      given_name: r.given_name,
      family_name: r.family_name,
      display_name: displayName(r.given_name, r.family_name),
      birth_date: String(r.birth_date),
      document_type: r.document_type,
      document_last4: r.document_last4,
      account_number: r.account_number,
      account_status: r.account_status,
    };
  }
}

type LoadedCase = Awaited<ReturnType<CasesService['load']>>;

/**
 * Each queue: what is waiting, oldest first, without the person's name (a case must be opened to
 * see it). The customer column is only used by the search, never returned.
 */
const QUEUE_SQL: Record<CaseType, string> = {
  RISK_REVIEW: `
    SELECT 'RISK_REVIEW' AS case_type, o.id AS case_id, NULL::text AS reference, o.status,
           q.operation_type AS label, o.currency, o.total_debit_minor::text AS amount_minor,
           NULL::text AS assigned_to, NULL::uuid AS pending_request_id, o.created_at AS created,
           o.user_id AS customer
      FROM app.payment_orders o JOIN app.payment_quotes q ON q.id = o.quote_id
     WHERE o.status = 'AWAITING_REVIEW'
     ORDER BY o.created_at`,
  RECOVERY: `
    SELECT 'RECOVERY' AS case_type, r.id AS case_id, NULL::text AS reference, r.status,
           CASE WHEN r.user_id IS NULL THEN 'UNKNOWN_ACCOUNT' ELSE 'KNOWN_ACCOUNT' END AS label,
           NULL::text AS currency, NULL::text AS amount_minor, NULL::text AS assigned_to,
           (SELECT id FROM app.ops_requests x WHERE x.case_id = r.id AND x.status = 'PENDING' LIMIT 1)
             AS pending_request_id,
           r.created_at AS created, r.user_id AS customer
      FROM app.recovery_cases r
     WHERE r.method = 'IDENTITY_REVIEW' AND r.status = 'REVIEW_REQUIRED'
     ORDER BY r.created_at`,
  KYC: `
    SELECT 'KYC' AS case_type, pa.id AS case_id, NULL::text AS reference, pa.kyc_status AS status,
           p.document_type AS label, NULL::text AS currency, NULL::text AS amount_minor,
           NULL::text AS assigned_to, NULL::uuid AS pending_request_id, pa.created_at AS created,
           pa.user_id AS customer
      FROM app.payment_accounts pa JOIN app.person_profiles p ON p.user_id = pa.user_id
     WHERE pa.kyc_status = 'PENDING' AND pa.organization_id IS NULL
     ORDER BY pa.created_at`,
  KYB: `
    SELECT 'KYB' AS case_type, o.id AS case_id, NULL::text AS reference, o.kyb_status AS status,
           o.country AS label, NULL::text AS currency, NULL::text AS amount_minor,
           NULL::text AS assigned_to, NULL::uuid AS pending_request_id, o.created_at AS created,
           o.created_by_user_id AS customer
      FROM app.organizations o
     WHERE o.kyb_status = 'PENDING'
     ORDER BY o.created_at`,
  RECONCILIATION: `
    SELECT 'RECONCILIATION' AS case_type, i.id AS case_id, i.reference, i.status, i.kind AS label,
           i.currency, i.difference_minor::text AS amount_minor, m.display_name AS assigned_to,
           (SELECT id FROM app.ops_requests x WHERE x.case_id = i.id AND x.status = 'PENDING' LIMIT 1)
             AS pending_request_id,
           i.created_at AS created, NULL::uuid AS customer
      FROM app.reconciliation_items i
      LEFT JOIN app.staff_members m ON m.user_id = i.assigned_to
     WHERE i.status IN ('OPEN', 'UNDER_REVIEW')
     ORDER BY i.due_at, i.created_at`,
  CLOSURE: `
    SELECT 'CLOSURE' AS case_type, c.id AS case_id, NULL::text AS reference, c.status,
           NULL::text AS label, pa.currency, NULL::text AS amount_minor, NULL::text AS assigned_to,
           NULL::uuid AS pending_request_id, c.created_at AS created, c.user_id AS customer
      FROM app.account_closure_requests c JOIN app.payment_accounts pa ON pa.id = c.payment_account_id
     WHERE c.status = 'REQUESTED'
     ORDER BY c.created_at`,
  DATA_RIGHTS: `
    SELECT 'DATA_RIGHTS' AS case_type, r.id AS case_id, r.reference, r.status, r.kind AS label,
           NULL::text AS currency, NULL::text AS amount_minor, NULL::text AS assigned_to,
           NULL::uuid AS pending_request_id, r.created_at AS created, r.user_id AS customer
      FROM app.data_rights_requests r
     WHERE r.status = 'OPEN'
     ORDER BY r.created_at`,
  SUPPORT: `
    SELECT 'SUPPORT' AS case_type, s.id AS case_id, s.reference, s.status,
           s.topic || ':' || s.subject_kind AS label, NULL::text AS currency,
           NULL::text AS amount_minor, m.display_name AS assigned_to,
           NULL::uuid AS pending_request_id, s.created_at AS created, s.customer_user_id AS customer
      FROM app.support_cases s
      LEFT JOIN app.staff_members m ON m.user_id = s.assigned_to
     WHERE s.status <> 'CLOSED'
     ORDER BY s.status = 'ANSWERED', s.created_at`,
  DISPUTE: `
    SELECT 'DISPUTE' AS case_type, d.id AS case_id, d.reference, d.status, d.category AS label,
           coalesce(d.currency, c.currency) AS currency,
           coalesce(d.amount_minor, c.principal_minor)::text AS amount_minor,
           m.display_name AS assigned_to,
           (SELECT id FROM app.ops_requests x WHERE x.case_id = d.id AND x.status = 'PENDING' LIMIT 1)
             AS pending_request_id,
           d.created_at AS created, d.customer_user_id AS customer
      FROM app.disputes d
      LEFT JOIN app.cash_operations c ON c.id = d.cash_operation_id
      LEFT JOIN app.staff_members m ON m.user_id = d.assigned_to
     WHERE d.status IN ('OPEN', 'UNDER_REVIEW')
     ORDER BY d.created_at`,
};

export function isCaseType(v: string): v is CaseType {
  return (CASE_TYPES as readonly string[]).includes(v);
}

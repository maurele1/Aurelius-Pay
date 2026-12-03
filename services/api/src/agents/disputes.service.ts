import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import type { SessionPrincipal } from '../access/access.decorators.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction, isUniqueViolation } from '../common/db.js';
import { enqueueOutbox } from '../payments/views.js';
import { PG_POOL } from '../tokens.js';
import { AgentsService } from './agents.service.js';
import { newReference } from './cash-common.js';
import {
  CATEGORY_RULES,
  categoryCatalogue,
  restrictionReason,
  type DisputeCategory,
} from './disputes.policy.js';

export type { DisputeCategory } from './disputes.policy.js';

interface DisputeRow {
  id: string;
  reference: string;
  category: DisputeCategory;
  status: string;
  opened_via: 'CUSTOMER' | 'AGENT' | 'SYSTEM';
  opened_by_user_id: string | null;
  customer_user_id: string;
  cash_operation_id: string | null;
  payment_order_id: string | null;
  agent_point_id: string | null;
  occurred_at: Date | null;
  currency: string | null;
  amount_minor: string | null;
  receipt_reference: string | null;
  description: string;
  assigned_team: string;
  created_at: Date;
}

interface OperationRow {
  id: string;
  kind: 'DEPOSIT' | 'WITHDRAWAL';
  status: string;
  location_id: string;
  operator_user_id: string | null;
  organization_id: string;
  currency: string;
  principal_minor: string;
  receipt_number: string;
  customer_user_id: string;
  created_at: Date;
}

interface OrderRow {
  id: string;
  status: string;
  operation_type: string;
  fee_minor: string;
  tax_total_minor: string;
}

export interface OpenDisputeInput {
  category: DisputeCategory;
  operationId?: string | undefined;
  paymentOrderId?: string | undefined;
  pointId?: string | undefined;
  occurredAt?: Date | undefined;
  amountMinor?: bigint | undefined;
  receiptReference?: string | undefined;
  description: string;
}

/** Withdrawals whose delivery started: a case freezes them (funds kept reserved). */
const DELIVERY_OPEN = ['DELIVERY_IN_PROGRESS', 'DELIVERY_DECLARED'];

/**
 * Cash disputes (spec ch. 11, 17 Dispute, 18 "Litiges", 23; ADR-0009). A customer's case is handled
 * by operations, independently of the agent concerned (TC-C05): the agent never reads it. A delivery
 * in doubt becomes DISPUTED and keeps its reservation: no refund and no second delivery (TC-C04).
 * Resolution comes with Phase 8; evidence is append-only.
 */
@Injectable()
export class DisputesService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly agents: AgentsService,
    private readonly audit: AuditService,
  ) {}

  /** GET /disputes/categories */
  categories() {
    return categoryCatalogue();
  }

  /** POST /disputes */
  async open(session: SessionPrincipal, input: OpenDisputeInput, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      const agent = session.audience === 'AGENT';
      const rule = CATEGORY_RULES[input.category];
      if (agent !== (rule.openedBy === 'AGENT')) {
        // The operator reports its own uncertain delivery; customers use the other categories.
        throw new ApiError('PERMISSION_DENIED', 'This kind of case cannot be opened here', {
          reason: 'CATEGORY',
        });
      }
      let op: OperationRow | undefined;
      if (input.operationId) {
        op = (
          await db.query<OperationRow>(
            `SELECT c.id, c.kind, c.status, c.location_id, c.operator_user_id, c.organization_id,
                    c.currency, c.principal_minor::text, c.receipt_number, pa.user_id AS customer_user_id,
                    c.created_at
               FROM app.cash_operations c JOIN app.payment_accounts pa ON pa.id = c.customer_account_id
              WHERE c.id = $1 FOR UPDATE OF c`,
            [input.operationId],
          )
        ).rows[0];
        const mine = agent
          ? op?.operator_user_id === session.userId
          : op?.customer_user_id === session.userId;
        if (!op || !mine) throw new ApiError('NOT_FOUND', 'Not found');
      }
      let order: OrderRow | undefined;
      if (input.paymentOrderId) {
        // Only an order the customer paid from their own account; anything else is not found.
        order = (
          await db.query<OrderRow>(
            `SELECT o.id, o.status, o.operation_type, o.fee_minor::text, o.tax_total_minor::text
               FROM app.payment_orders o JOIN app.payment_accounts pa ON pa.id = o.payer_account_id
              WHERE o.id = $1 AND pa.user_id = $2 AND pa.organization_id IS NULL`,
            [input.paymentOrderId, session.userId],
          )
        ).rows[0];
        if (!order || agent) throw new ApiError('NOT_FOUND', 'Not found');
      }
      if (agent) {
        // Still a member allowed to operate at this agent (a revoked operator cannot report).
        await this.agents.requireMember(session.userId, op!.organization_id, 'cash.operate', db);
      }
      this.checkCategory(input, op);
      this.checkPaymentCategory(input, order);

      let pointId = input.pointId ?? op?.location_id ?? null;
      if (input.category === 'DEPOSIT_NOT_CREDITED') {
        const point = await db.query('SELECT 1 FROM app.agent_points WHERE location_id = $1', [
          input.pointId,
        ]);
        if (!point.rowCount) throw new ApiError('NOT_FOUND', 'Not found');
        pointId = input.pointId!;
      }
      const currency =
        op?.currency ??
        (
          await db.query<{ currency: string }>(
            `SELECT currency FROM app.payment_accounts WHERE user_id = $1 AND status <> 'CLOSED'
              ORDER BY created_at LIMIT 1`,
            [session.userId],
          )
        ).rows[0]?.currency;
      if (!currency) throw new ApiError('IDENTITY_REQUIRED', 'Open an account first');

      // A delivery in doubt is frozen: it keeps its reservation and is never redone.
      if (op && op.kind === 'WITHDRAWAL' && DELIVERY_OPEN.includes(op.status)) {
        await db.query(
          `UPDATE app.cash_operations SET status = 'DISPUTED', status_reason = $2, updated_at = now()
            WHERE id = $1`,
          [op.id, agent ? 'AGENT_REPORTED' : 'CUSTOMER_DISPUTED'],
        );
        await db.query(
          `INSERT INTO app.cash_operation_events (operation_id, from_status, to_status, reason, actor_user_id)
           VALUES ($1, $2, 'DISPUTED', $3, $4)`,
          [op.id, op.status, agent ? 'AGENT_REPORTED' : 'CUSTOMER_DISPUTED', session.userId],
        );
      }
      // A payment case takes its amount from the order in the database (migration 0021).
      const amount =
        rule.subject === 'CASH_OPERATION' || input.category === 'DEPOSIT_NOT_CREDITED'
          ? (input.amountMinor ?? (op ? BigInt(op.principal_minor) : undefined))
          : undefined;
      await db.query('SAVEPOINT dispute');
      let row: DisputeRow;
      try {
        row = (
          await db.query<DisputeRow>(
            `INSERT INTO app.disputes (reference, category, opened_via, opened_by_user_id,
               customer_user_id, cash_operation_id, payment_order_id, agent_point_id, occurred_at,
               currency, amount_minor, receipt_reference, description)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
            [
              newReference('DS'),
              input.category,
              agent ? 'AGENT' : 'CUSTOMER',
              session.userId,
              op?.customer_user_id ?? session.userId,
              op?.id ?? null,
              order?.id ?? null,
              pointId,
              input.occurredAt ?? op?.created_at ?? null,
              amount === undefined ? null : currency,
              amount?.toString() ?? null,
              input.receiptReference ?? op?.receipt_number ?? null,
              input.description,
            ],
          )
        ).rows[0]!;
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT dispute');
        if (
          isUniqueViolation(err, 'disputes_one_open_per_operation') ||
          isUniqueViolation(err, 'disputes_one_open_per_order') ||
          isUniqueViolation(err, 'disputes_one_open_compromised')
        ) {
          throw new ApiError(
            'CONFLICT',
            'A case is already open for this operation; add evidence to it',
            {
              reason: 'DISPUTE_OPEN',
            },
          );
        }
        throw err;
      }
      if (rule.protects) await this.protect(db, session, row);
      await enqueueOutbox(db, {
        topic: 'dispute.opened',
        aggregateType: 'dispute',
        aggregateId: row.id,
        dedupeKey: row.id,
        payload: { dispute_id: row.id, user_id: row.customer_user_id },
      });
      await this.audit.record(
        {
          actorUserId: session.userId,
          action: 'DISPUTE_OPENED',
          objectType: 'dispute',
          objectId: row.id,
          correlationId,
          details: { category: row.category, opened_via: row.opened_via },
        },
        db,
      );
      return this.view(db, row, session.userId);
    });
  }

  /** GET /disputes/{id}: the customer concerned, or the operator who reported it. */
  async get(session: SessionPrincipal, disputeId: string) {
    const row = await this.visible(this.pool, session, disputeId);
    return this.view(this.pool, row, session.userId);
  }

  /** POST /disputes/{id}/evidence */
  async addEvidence(
    session: SessionPrincipal,
    disputeId: string,
    input: { kind: 'NOTE' | 'REFERENCE'; content: string },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const row = await this.visible(db, session, disputeId);
      if (row.status !== 'OPEN' && row.status !== 'UNDER_REVIEW') {
        throw new ApiError('CONFLICT', 'This case is closed', { status: row.status });
      }
      const count = await db.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM app.dispute_evidence WHERE dispute_id = $1 AND added_by_user_id = $2',
        [row.id, session.userId],
      );
      if (count.rows[0]!.n >= 20) {
        throw new ApiError('RATE_LIMITED', 'Too many pieces of evidence for this case');
      }
      await db.query(
        `INSERT INTO app.dispute_evidence (dispute_id, added_by_user_id, kind, content)
         VALUES ($1, $2, $3, $4)`,
        [row.id, session.userId, input.kind, input.content],
      );
      await this.audit.record(
        {
          actorUserId: session.userId,
          action: 'DISPUTE_EVIDENCE_ADDED',
          objectType: 'dispute',
          objectId: row.id,
          correlationId,
        },
        db,
      );
      return this.view(db, row, session.userId);
    });
  }

  /**
   * Account compromised (spec ch. 16, 23): the person's own accounts stop debiting at once and
   * every other session ends. Consultation and incoming money stay; only support lifts it.
   */
  private async protect(db: Queryable, session: SessionPrincipal, row: DisputeRow) {
    const restricted = await db.query<{ id: string }>(
      `UPDATE app.payment_accounts SET status = 'RESTRICTED'
        WHERE user_id = $1 AND organization_id IS NULL AND status = 'ACTIVE' RETURNING id`,
      [session.userId],
    );
    for (const a of restricted.rows) {
      await db.query(
        `INSERT INTO app.account_status_history (payment_account_id, from_status, to_status, reason, actor_user_id)
         VALUES ($1, 'ACTIVE', 'RESTRICTED', $2, $3)`,
        [a.id, restrictionReason(row.reference), session.userId],
      );
    }
    await db.query(
      `UPDATE app.sessions SET revoked_at = now(), revoke_reason = 'ACCOUNT_COMPROMISED'
        WHERE user_id = $1 AND family_id <> $2 AND revoked_at IS NULL`,
      [session.userId, session.familyId],
    );
    await this.audit.record(
      {
        actorUserId: session.userId,
        action: 'ACCOUNT_RESTRICTED',
        objectType: 'dispute',
        objectId: row.id,
        details: { accounts: restricted.rowCount ?? 0, reason: 'ACCOUNT_COMPROMISED' },
      },
      db,
    );
  }

  /** Payment categories name one completed order of the customer (ADR-0022). */
  private checkPaymentCategory(input: OpenDisputeInput, order: OrderRow | undefined) {
    const rule = CATEGORY_RULES[input.category];
    const refuse = (reason: string) =>
      new ApiError('VALIDATION_FAILED', 'This case does not match the payment', { reason });
    if (rule.subject === 'CASH_OPERATION' || input.category === 'DEPOSIT_NOT_CREDITED') {
      if (order) throw refuse('NOT_A_CASH_OPERATION');
      return;
    }
    if (input.operationId) throw refuse('NOT_A_PAYMENT');
    if (rule.subject === 'NONE' && order) throw refuse('NO_PAYMENT_EXPECTED');
    if (rule.subject === 'PAYMENT_ORDER' && !order) {
      throw new ApiError('VALIDATION_FAILED', 'Choose the payment concerned', {
        fields: ['payment_order_id'],
      });
    }
    if (!order) return;
    if (order.status !== 'COMPLETED') {
      // Not paid: nothing to dispute; the order's own status says what happens next.
      throw new ApiError('CONFLICT', 'This payment is not completed', { status: order.status });
    }
    if (rule.operationTypes && !rule.operationTypes.includes(order.operation_type)) {
      throw refuse('OPERATION_TYPE');
    }
    if (
      input.category === 'UNEXPECTED_FEES' &&
      BigInt(order.fee_minor) + BigInt(order.tax_total_minor) === 0n
    ) {
      throw refuse('NO_FEES');
    }
  }

  private checkCategory(input: OpenDisputeInput, op: OperationRow | undefined) {
    const refuse = (reason: string) =>
      new ApiError('VALIDATION_FAILED', 'This case does not match the operation', { reason });
    switch (input.category) {
      case 'DEPOSIT_NOT_CREDITED':
        // Spec ch. 11: the point, the time, the amount and the references available.
        if (!input.pointId || !input.occurredAt || input.amountMinor === undefined) {
          throw new ApiError('VALIDATION_FAILED', 'Give the point, the time and the amount', {
            fields: ['agent_point_id', 'occurred_at', 'amount_minor'],
          });
        }
        if (input.occurredAt.getTime() > Date.now()) throw refuse('OCCURRED_IN_FUTURE');
        if (op && (op.kind !== 'DEPOSIT' || op.location_id !== input.pointId)) {
          throw refuse('NOT_THIS_DEPOSIT');
        }
        return;
      case 'CASH_NOT_RECEIVED':
        if (!op || op.kind !== 'WITHDRAWAL') throw refuse('NOT_A_WITHDRAWAL');
        if (![...DELIVERY_OPEN, 'COMPLETED'].includes(op.status)) {
          // Not handed over yet: cancel the withdrawal instead.
          throw new ApiError('CONFLICT', 'This withdrawal can still be cancelled', {
            status: op.status,
          });
        }
        return;
      case 'INCORRECT_AMOUNT':
        if (!op || ![...DELIVERY_OPEN, 'COMPLETED'].includes(op.status)) {
          throw refuse('NOT_HANDED_OVER');
        }
        return;
      case 'CASH_DELIVERY_UNCERTAIN':
        if (!op || op.kind !== 'WITHDRAWAL' || !DELIVERY_OPEN.includes(op.status)) {
          throw refuse('NO_DELIVERY_IN_PROGRESS');
        }
        return;
      default:
        // Payment and account categories: checked by checkPaymentCategory.
        return;
    }
  }

  private async visible(db: Queryable, session: SessionPrincipal, id: string): Promise<DisputeRow> {
    const { rows } = await db.query<DisputeRow>('SELECT * FROM app.disputes WHERE id = $1', [id]);
    const row = rows[0];
    const allowed =
      row &&
      (session.audience === 'AGENT'
        ? row.opened_via === 'AGENT' && row.opened_by_user_id === session.userId
        : session.audience === 'CUSTOMER' && row.customer_user_id === session.userId);
    if (!allowed) throw new ApiError('NOT_FOUND', 'Not found');
    return row;
  }

  private async view(db: Queryable, row: DisputeRow, userId: string) {
    // Each party sees what it wrote itself; the case is decided by operations (Phase 8).
    const evidence = await db.query<{ kind: string; content: string; created_at: Date }>(
      `SELECT kind, content, created_at FROM app.dispute_evidence
        WHERE dispute_id = $1 AND added_by_user_id = $2 ORDER BY created_at`,
      [row.id, userId],
    );
    const op = row.cash_operation_id
      ? (
          await db.query<{ status: string; kind: string }>(
            'SELECT status, kind FROM app.cash_operations WHERE id = $1',
            [row.cash_operation_id],
          )
        ).rows[0]
      : undefined;
    const restricted = CATEGORY_RULES[row.category].protects
      ? (
          await db.query(
            `SELECT 1 FROM app.payment_accounts pa
              WHERE pa.user_id = $1 AND pa.organization_id IS NULL AND pa.status = 'RESTRICTED'
                AND (SELECT h.reason FROM app.account_status_history h
                      WHERE h.payment_account_id = pa.id ORDER BY h.id DESC LIMIT 1) = $2`,
            [row.customer_user_id, restrictionReason(row.reference)],
          )
        ).rowCount! > 0
      : false;
    return {
      dispute_id: row.id,
      reference: row.reference,
      category: row.category,
      status: row.status,
      opened_via: row.opened_via,
      cash_operation_id: row.cash_operation_id,
      operation_status: op?.status ?? null,
      payment_order_id: row.payment_order_id,
      /** Account compromised: debits stay stopped until support lifts the restriction. */
      account_restricted: restricted,
      agent_point_id: row.agent_point_id,
      occurred_at: row.occurred_at?.toISOString() ?? null,
      currency: row.currency,
      amount_minor: row.amount_minor,
      receipt_reference: row.receipt_reference,
      /** Handled by operations, never by the agent concerned. */
      assigned_team: row.assigned_team,
      /** A disputed withdrawal keeps its funds reserved until the case is decided. */
      funds_reserved: op?.kind === 'WITHDRAWAL' && op.status === 'DISPUTED',
      automatic_refund: false,
      evidence: evidence.rows.map((e) => ({
        kind: e.kind,
        content: e.content,
        created_at: e.created_at.toISOString(),
      })),
      created_at: row.created_at.toISOString(),
    };
  }
}

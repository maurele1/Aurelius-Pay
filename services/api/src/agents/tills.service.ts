import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction, isUniqueViolation } from '../common/db.js';
import { can } from '../organizations/roles.js';
import { PG_POOL } from '../tokens.js';
import { AGENTS_POLICY } from './agents.policy.js';
import { AgentsService } from './agents.service.js';

export interface TillRow {
  id: string;
  organization_id: string;
  location_id: string;
  operator_user_id: string;
  currency: string;
  status: 'OPEN' | 'CLOSED';
  opened_at: Date;
  closed_at: Date | null;
}

interface CountRow {
  id: string;
  till_id: string;
  kind: 'OPENING' | 'INTERIM' | 'CLOSING';
  counted_minor: string;
  expected_minor: string;
  variance_minor: string;
  counted_by: string;
  requires_review: boolean;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  review_note: string | null;
  created_at: Date;
}

/**
 * Agent tills (spec ch. 11 "Liquidité et supervision", ch. 17 AgentTill): one cash session of one
 * operator at one point. The server knows what cash the till should hold (the opening count plus
 * the cash received for deposits); a count records what the operator found and the variance. A
 * count is a declaration, never a bank proof, and posts nothing to the ledger. A variance above
 * the threshold is reviewed by another owner or supervisor.
 */
@Injectable()
export class TillsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly agents: AgentsService,
    private readonly audit: AuditService,
  ) {}

  async open(
    userId: string,
    input: { pointId: string; openingCountMinor: bigint },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const orgId = await orgOfPoint(db, input.pointId);
      const { m, profile } = await this.agents.requireMember(userId, orgId, 'cash.operate', db);
      const point = await this.agents.point(db, m, input.pointId);
      this.agents.requireServing(m, profile, point);
      const currency = await floatCurrency(db, profile.float_ledger_account_id);
      const inserted = await db
        .query<TillRow>(
          `INSERT INTO app.agent_tills (organization_id, location_id, operator_user_id, currency)
           VALUES ($1, $2, $3, $4) RETURNING *`,
          [orgId, input.pointId, userId, currency],
        )
        .catch((err: unknown) => {
          if (isUniqueViolation(err, 'agent_tills_one_open_idx')) {
            throw new ApiError('CONFLICT', 'Close your open till before opening another one');
          }
          throw err;
        });
      const till = inserted.rows[0]!;
      await db.query(
        `INSERT INTO app.agent_till_counts (till_id, kind, counted_minor, expected_minor,
           variance_minor, counted_by, requires_review)
         VALUES ($1, 'OPENING', $2, $2, 0, $3, false)`,
        [till.id, input.openingCountMinor.toString(), userId],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'AGENT_TILL_OPENED',
          objectType: 'agent_till',
          objectId: till.id,
          correlationId,
          details: { organization_id: orgId, location_id: input.pointId },
        },
        db,
      );
      return this.view(db, till.id, userId);
    });
  }

  async count(
    userId: string,
    tillId: string,
    input: { kind: 'INTERIM' | 'CLOSING'; countedMinor: bigint },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      // The till's row serializes counts with the deposits served on it.
      const till = (
        await db.query<TillRow>('SELECT * FROM app.agent_tills WHERE id = $1 FOR UPDATE', [tillId])
      ).rows[0];
      // Only the operator counts its own till.
      if (!till || till.operator_user_id !== userId) throw new ApiError('NOT_FOUND', 'Not found');
      await this.agents.requireMember(userId, till.organization_id, 'cash.operate', db);
      if (till.status !== 'OPEN') throw new ApiError('CONFLICT', 'This till is closed');
      if (input.kind === 'CLOSING') {
        // A withdrawal accepted or being handed over keeps its till open.
        const open = await db.query(
          `SELECT 1 FROM app.cash_operations
            WHERE till_id = $1 AND kind = 'WITHDRAWAL'
              AND status IN ('ACCEPTED', 'DELIVERY_IN_PROGRESS', 'DELIVERY_DECLARED') LIMIT 1`,
          [till.id],
        );
        if (open.rowCount) {
          throw new ApiError('CONFLICT', 'Finish the withdrawals in progress first', {
            reason: 'WITHDRAWAL_IN_PROGRESS',
          });
        }
      }
      const expected = await expectedCash(db, till.id);
      const variance = input.countedMinor - expected;
      const threshold = AGENTS_POLICY.tillVarianceReviewAboveMinor[till.currency];
      if (threshold === undefined) {
        throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
          component: 'TILL_REVIEW',
        });
      }
      const review = variance > threshold || -variance > threshold;
      const { rows } = await db.query<CountRow>(
        `INSERT INTO app.agent_till_counts (till_id, kind, counted_minor, expected_minor,
           variance_minor, counted_by, requires_review)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          till.id,
          input.kind,
          input.countedMinor.toString(),
          expected.toString(),
          variance.toString(),
          userId,
          review,
        ],
      );
      if (input.kind === 'CLOSING') {
        await db.query(
          `UPDATE app.agent_tills SET status = 'CLOSED', closed_at = now() WHERE id = $1`,
          [till.id],
        );
      }
      await this.audit.record(
        {
          actorUserId: userId,
          action: input.kind === 'CLOSING' ? 'AGENT_TILL_CLOSED' : 'AGENT_TILL_COUNTED',
          objectType: 'agent_till',
          objectId: till.id,
          correlationId,
          details: { variance_minor: variance.toString(), requires_review: review },
        },
        db,
      );
      return countView(rows[0]!, userId);
    });
  }

  /** POST /agent-till-counts/{id}/reviews: a second person accepts a variance. */
  async review(userId: string, countId: string, note: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<CountRow & { organization_id: string; location_id: string }>(
        `SELECT c.*, t.organization_id, t.location_id FROM app.agent_till_counts c
           JOIN app.agent_tills t ON t.id = c.till_id WHERE c.id = $1 FOR UPDATE OF c`,
        [countId],
      );
      const c = rows[0];
      if (!c) throw new ApiError('NOT_FOUND', 'Not found');
      const { m } = await this.agents.requireMember(userId, c.organization_id, 'org.view', db);
      await this.agents.point(db, m, c.location_id);
      if (!can(m.role, 'tills.review'))
        throw new ApiError('PERMISSION_DENIED', 'Permission denied');
      if (c.counted_by === userId) {
        throw new ApiError('PERMISSION_DENIED', 'Another member must review this count', {
          reason: 'SECOND_APPROVER_REQUIRED',
        });
      }
      if (!c.requires_review || c.reviewed_by) {
        throw new ApiError('CONFLICT', 'This count has nothing to review');
      }
      const updated = await db.query<CountRow>(
        `UPDATE app.agent_till_counts SET reviewed_by = $2, reviewed_at = now(), review_note = $3
          WHERE id = $1 RETURNING *`,
        [countId, userId, note],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'AGENT_TILL_COUNT_REVIEWED',
          objectType: 'agent_till_count',
          objectId: countId,
          correlationId,
        },
        db,
      );
      return countView(updated.rows[0]!, userId);
    });
  }

  /**
   * GET /agent-tills: the operator's own tills, newest first (the agent app finds its open till
   * after a restart). A till of an agent the operator no longer belongs to is left out.
   */
  async listMine(userId: string, status: 'OPEN' | 'CLOSED' | undefined) {
    const { rows } = await this.pool.query<{ id: string }>(
      `SELECT id FROM app.agent_tills
        WHERE operator_user_id = $1 AND ($2::text IS NULL OR status = $2)
        ORDER BY opened_at DESC, id LIMIT 20`,
      [userId, status ?? null],
    );
    const tills = [];
    for (const r of rows) {
      const view = await this.view(this.pool, r.id, userId).catch((e: unknown) => {
        if (e instanceof ApiError) return undefined;
        throw e;
      });
      if (view) tills.push(view);
    }
    return { tills };
  }

  async get(userId: string, tillId: string) {
    const view = await this.view(this.pool, tillId, userId);
    if (!view) throw new ApiError('NOT_FOUND', 'Not found');
    return view;
  }

  /** Its operator sees a till; so do the owners and supervisors of its agent. */
  private async view(db: Queryable, tillId: string, userId: string) {
    const till = (await db.query<TillRow>('SELECT * FROM app.agent_tills WHERE id = $1', [tillId]))
      .rows[0];
    if (!till) return undefined;
    if (till.operator_user_id !== userId) {
      const { m } = await this.agents.requireMember(userId, till.organization_id, 'org.view', db);
      if (!can(m.role, 'tills.review')) throw new ApiError('NOT_FOUND', 'Not found');
    } else {
      await this.agents.requireMember(userId, till.organization_id, 'cash.operate', db);
    }
    const counts = await db.query<CountRow>(
      'SELECT * FROM app.agent_till_counts WHERE till_id = $1 ORDER BY created_at, id',
      [tillId],
    );
    const deposits = await db.query<{ n: number; total: string }>(
      `SELECT count(*)::int AS n, coalesce(sum(cash_in_minor), 0)::text AS total
         FROM app.cash_operations WHERE till_id = $1 AND kind = 'DEPOSIT' AND status = 'COMPLETED'`,
      [tillId],
    );
    const withdrawals = await db.query<{ n: number; total: string }>(
      `SELECT count(*)::int AS n, coalesce(sum(cash_out_minor), 0)::text AS total
         FROM app.cash_operations
        WHERE till_id = $1 AND kind = 'WITHDRAWAL' AND delivery_started_at IS NOT NULL`,
      [tillId],
    );
    return {
      till_id: till.id,
      organization_id: till.organization_id,
      agent_point_id: till.location_id,
      currency: till.currency,
      status: till.status,
      operated_by_me: till.operator_user_id === userId,
      /** Cash the till should hold by the server's records: a reference, never a bank proof. */
      expected_cash_minor: (await expectedCash(db, till.id)).toString(),
      deposits: { count: deposits.rows[0]!.n, cash_in_minor: deposits.rows[0]!.total },
      /** Withdrawals whose delivery started (handed over, or in doubt). */
      withdrawals: { count: withdrawals.rows[0]!.n, cash_out_minor: withdrawals.rows[0]!.total },
      counts: counts.rows.map((c) => countView(c, userId)),
      opened_at: till.opened_at.toISOString(),
      closed_at: till.closed_at?.toISOString() ?? null,
    };
  }
}

export async function orgOfPoint(db: Queryable, pointId: string): Promise<string> {
  const { rows } = await db.query<{ organization_id: string }>(
    'SELECT organization_id FROM app.agent_points WHERE location_id = $1',
    [pointId],
  );
  if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
  return rows[0].organization_id;
}

async function floatCurrency(db: Queryable, floatId: string): Promise<string> {
  const { rows } = await db.query<{ currency: string }>(
    'SELECT currency FROM ledger.ledger_accounts WHERE id = $1',
    [floatId],
  );
  return rows[0]!.currency;
}

/**
 * Opening count, plus cash received for completed deposits, less cash of the withdrawals whose
 * delivery started on this till (a delivery in doubt is counted as handed over).
 */
export async function expectedCash(db: Queryable, tillId: string): Promise<bigint> {
  const { rows } = await db.query<{ v: string }>(
    `SELECT ((SELECT counted_minor FROM app.agent_till_counts WHERE till_id = $1 AND kind = 'OPENING')
           + (SELECT coalesce(sum(cash_in_minor), 0) FROM app.cash_operations
               WHERE till_id = $1 AND kind = 'DEPOSIT' AND status = 'COMPLETED')
           - (SELECT coalesce(sum(cash_out_minor), 0) FROM app.cash_operations
               WHERE till_id = $1 AND kind = 'WITHDRAWAL' AND delivery_started_at IS NOT NULL))::text AS v`,
    [tillId],
  );
  return BigInt(rows[0]!.v);
}

function countView(c: CountRow, userId: string) {
  return {
    count_id: c.id,
    till_id: c.till_id,
    kind: c.kind,
    counted_minor: c.counted_minor,
    expected_minor: c.expected_minor,
    variance_minor: c.variance_minor,
    counted_by_me: c.counted_by === userId,
    requires_review: c.requires_review,
    reviewed: c.reviewed_by !== null,
    review_note: c.review_note,
    created_at: c.created_at.toISOString(),
  };
}

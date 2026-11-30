import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { PinService } from '../access/pin.service.js';
import { SessionService } from '../access/session.service.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { enqueueOutbox } from '../payments/views.js';
import { PG_POOL } from '../tokens.js';

/** Why a closure cannot be asked now; the customer settles it first (ADR-0016). */
export type ClosureBlocker =
  | 'BALANCE_NOT_ZERO'
  | 'OPERATIONS_PENDING'
  | 'GROUP_MEMBERSHIP'
  | 'DISPUTE_OPEN'
  | 'ACCOUNT_NOT_ACTIVE';

export interface ClosureRequestRow {
  id: string;
  payment_account_id: string;
  user_id: string;
  status: 'REQUESTED' | 'CANCELLED' | 'CLOSED' | 'REJECTED';
  reason: string | null;
  created_at: Date;
  decided_at: Date | null;
}

interface Actor {
  actorUserId: string;
  correlationId: string | null;
}

/**
 * Closing a personal account (spec ch. 5 "Fermeture demandée" / "Fermé", ch. 21; ADR-0016).
 *
 * The holder asks with their PIN, once the account is empty and nothing is open. From then on the
 * wallet is frozen in the ledger. Support then closes it (or refuses, and the account is active
 * again). Closing revokes every way in when no other account remains; nothing is deleted.
 */
@Injectable()
export class ClosureService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly pins: PinService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
  ) {}

  /** What stands in the way of a closure now (empty list: it can be asked). */
  async blockers(db: Queryable, accountId: string): Promise<ClosureBlocker[]> {
    const { rows } = await db.query<{
      status: string;
      posted: string;
      held: string;
      groups: boolean;
      disputes: boolean;
    }>(
      `SELECT pa.status, b.posted_minor::text AS posted, b.held_minor::text AS held,
              EXISTS (SELECT 1 FROM app.group_memberships m JOIN app.groups g ON g.id = m.group_id
                       WHERE m.payment_account_id = pa.id AND m.status = 'ACTIVE'
                         AND g.status <> 'COMPLETED') AS groups,
              EXISTS (SELECT 1 FROM app.disputes d
                       WHERE d.customer_user_id = pa.user_id AND d.status IN ('OPEN', 'UNDER_REVIEW'))
                AS disputes
         FROM app.payment_accounts pa
         JOIN ledger.account_balances b ON b.account_id = pa.ledger_account_id
        WHERE pa.id = $1`,
      [accountId],
    );
    const r = rows[0];
    if (!r) return ['ACCOUNT_NOT_ACTIVE'];
    const out: ClosureBlocker[] = [];
    if (r.status !== 'ACTIVE') out.push('ACCOUNT_NOT_ACTIVE');
    if (r.posted !== '0') out.push('BALANCE_NOT_ZERO');
    if (r.held !== '0') out.push('OPERATIONS_PENDING');
    if (r.groups) out.push('GROUP_MEMBERSHIP');
    if (r.disputes) out.push('DISPUTE_OPEN');
    return out;
  }

  /** The holder's view: current request (if any) and what blocks a new one. */
  async status(userId: string, accountId: string) {
    const account = await this.owned(this.pool, userId, accountId);
    const { rows } = await this.pool.query<ClosureRequestRow>(
      `SELECT * FROM app.account_closure_requests WHERE payment_account_id = $1
        ORDER BY created_at DESC LIMIT 1`,
      [accountId],
    );
    return {
      account_id: accountId,
      account_status: account.status,
      request: rows[0] ? requestView(rows[0]) : null,
      blockers: account.status === 'ACTIVE' ? await this.blockers(this.pool, accountId) : [],
    };
  }

  /** The holder asks: PIN checked (and counted), account empty, nothing open. */
  async request(
    userId: string,
    accountId: string,
    pin: string,
    reason: string | null,
    correlationId: string | null,
  ) {
    await this.owned(this.pool, userId, accountId);
    await this.pins.verify(userId, pin, correlationId);
    return inTransaction(this.pool, async (db) => {
      const account = await this.owned(db, userId, accountId, true);
      const blockers = await this.blockers(db, account.id);
      if (blockers.length) {
        throw new ApiError('CONFLICT', 'The account cannot be closed yet', {
          reason: blockers[0]!,
          blockers,
        });
      }
      const { rows } = await db.query<ClosureRequestRow>(
        `INSERT INTO app.account_closure_requests (payment_account_id, user_id, reason)
         VALUES ($1, $2, $3) RETURNING *`,
        [account.id, userId, reason],
      );
      await this.setStatus(
        db,
        account.id,
        'ACTIVE',
        'CLOSURE_REQUESTED',
        'Closure asked by the holder',
        userId,
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'ACCOUNT_CLOSURE_REQUESTED',
          objectType: 'payment_account',
          objectId: account.id,
          correlationId,
        },
        db,
      );
      return requestView(rows[0]!);
    });
  }

  /** The holder withdraws a pending request: the account is active again. */
  async cancel(userId: string, accountId: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      await this.owned(db, userId, accountId, true);
      const r = await this.open(db, accountId);
      if (!r) throw new ApiError('CONFLICT', 'No closure is pending', { reason: 'NO_REQUEST' });
      const { rows } = await db.query<ClosureRequestRow>(
        `UPDATE app.account_closure_requests SET status = 'CANCELLED', decided_at = now()
          WHERE id = $1 RETURNING *`,
        [r.id],
      );
      await this.setStatus(
        db,
        accountId,
        'CLOSURE_REQUESTED',
        'ACTIVE',
        'Closure withdrawn by the holder',
        userId,
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'ACCOUNT_CLOSURE_CANCELLED',
          objectType: 'payment_account',
          objectId: accountId,
          correlationId,
        },
        db,
      );
      return requestView(rows[0]!);
    });
  }

  // ---- support's decision (called by the cases service, decision already recorded) ----

  async loadRequest(db: Queryable, id: string, lock: boolean): Promise<ClosureRequestRow | null> {
    const { rows } = await db.query<ClosureRequestRow>(
      `SELECT * FROM app.account_closure_requests WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
    return rows[0] ?? null;
  }

  /**
   * CLOSE: the account becomes CLOSED (the database checks it is empty and that this decision
   * exists). Without another open account, the person's passkeys, sessions and backup codes are
   * revoked and the user is closed. Every record stays.
   */
  async close(db: Queryable, r: ClosureRequestRow, actor: Actor) {
    await this.setStatus(
      db,
      r.payment_account_id,
      'CLOSURE_REQUESTED',
      'CLOSED',
      'Closed after review',
      actor.actorUserId,
    );
    await db.query(
      `UPDATE app.account_closure_requests SET status = 'CLOSED', decided_at = now() WHERE id = $1`,
      [r.id],
    );
    const others = await db.query(
      `SELECT 1 FROM app.payment_accounts
        WHERE user_id = $1 AND id <> $2 AND status NOT IN ('CLOSED', 'DRAFT', 'VERIFICATION_PENDING')
        LIMIT 1`,
      [r.user_id, r.payment_account_id],
    );
    const lastAccount = others.rowCount === 0;
    if (lastAccount) {
      await db.query(
        `UPDATE app.device_credentials SET revoked_at = now(), revoke_reason = 'ACCOUNT_CLOSED'
          WHERE user_id = $1 AND revoked_at IS NULL`,
        [r.user_id],
      );
      await this.sessions.revokeAllForUser(db, r.user_id, 'ACCOUNT_CLOSED');
      await db.query(
        `UPDATE app.backup_codes SET revoked_at = now()
          WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [r.user_id],
      );
      await db.query(`UPDATE app.users SET status = 'CLOSED' WHERE id = $1`, [r.user_id]);
    }
    await this.audit.record(
      {
        ...actor,
        action: 'ACCOUNT_CLOSED',
        objectType: 'payment_account',
        objectId: r.payment_account_id,
        details: { holder_user_id: r.user_id, last_account: lastAccount },
      },
      db,
    );
    await enqueueOutbox(db, {
      topic: 'account.closed',
      aggregateType: 'payment_account',
      aggregateId: r.payment_account_id,
      dedupeKey: `${r.id}:closed`,
      payload: { user_id: r.user_id, payment_account_id: r.payment_account_id },
    });
  }

  /** REJECT: the request ends and the account is active again; the holder is told. */
  async reject(db: Queryable, r: ClosureRequestRow, actor: Actor) {
    await db.query(
      `UPDATE app.account_closure_requests SET status = 'REJECTED', decided_at = now() WHERE id = $1`,
      [r.id],
    );
    await this.setStatus(
      db,
      r.payment_account_id,
      'CLOSURE_REQUESTED',
      'ACTIVE',
      'Closure refused after review',
      actor.actorUserId,
    );
    await enqueueOutbox(db, {
      topic: 'account.closure_rejected',
      aggregateType: 'payment_account',
      aggregateId: r.payment_account_id,
      dedupeKey: `${r.id}:rejected`,
      payload: { user_id: r.user_id, payment_account_id: r.payment_account_id },
    });
  }

  // ---- helpers ----

  private async open(db: Queryable, accountId: string) {
    const { rows } = await db.query<ClosureRequestRow>(
      `SELECT * FROM app.account_closure_requests
        WHERE payment_account_id = $1 AND status = 'REQUESTED' FOR UPDATE`,
      [accountId],
    );
    return rows[0] ?? null;
  }

  /** Another holder's account, or a business account, answers exactly like a missing one. */
  private async owned(db: Queryable, userId: string, accountId: string, lock = false) {
    const { rows } = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM app.payment_accounts
        WHERE id = $1 AND user_id = $2 AND organization_id IS NULL
          AND ledger_account_id IS NOT NULL${lock ? ' FOR UPDATE' : ''}`,
      [accountId, userId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }

  private async setStatus(
    db: Queryable,
    accountId: string,
    from: string,
    to: string,
    reason: string,
    actorUserId: string,
  ) {
    // The database re-checks, under the balance lock, that the account is empty (AP018): money
    // that arrived since the check above refuses the request instead of being frozen in.
    const { rowCount } = await db
      .query('UPDATE app.payment_accounts SET status = $3 WHERE id = $1 AND status = $2', [
        accountId,
        from,
        to,
      ])
      .catch((err: unknown) => {
        if ((err as { code?: string }).code === 'AP018') {
          throw new ApiError('CONFLICT', 'The account cannot be closed yet', {
            reason: 'BALANCE_NOT_ZERO',
            blockers: ['BALANCE_NOT_ZERO'],
          });
        }
        throw err;
      });
    if (rowCount !== 1) {
      throw new ApiError('CONFLICT', 'The account changed meanwhile', {
        reason: 'ACCOUNT_NOT_ACTIVE',
      });
    }
    await db.query(
      `INSERT INTO app.account_status_history (payment_account_id, from_status, to_status, reason, actor_user_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [accountId, from, to, reason, actorUserId],
    );
  }
}

export function requestView(r: ClosureRequestRow) {
  return {
    closure_request_id: r.id,
    account_id: r.payment_account_id,
    status: r.status,
    reason: r.reason,
    created_at: r.created_at.toISOString(),
    decided_at: r.decided_at?.toISOString() ?? null,
  };
}

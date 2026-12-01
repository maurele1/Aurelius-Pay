import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { formatAccountNumber, isValidAccountNumber } from '../accounts/account-number.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { FeatureFlagsService } from '../common/feature-flags.service.js';
import { RateLimitService } from '../common/rate-limit.service.js';
import { displayName, maskAccountNumber } from '../payments/beneficiaries.service.js';
import { PG_POOL } from '../tokens.js';
import { REQUESTS_POLICY } from './payment-requests.policy.js';

export interface NewRequest {
  payerAccountNumber: string;
  payeeAccountId?: string | undefined;
  amountMinor: bigint;
  currency: string;
  reason?: string | undefined;
  ttlSeconds?: number | undefined;
}

interface RequestRow {
  id: string;
  created_by_user_id: string;
  payee_account_id: string;
  payer_account_id: string;
  currency: string;
  amount_minor: string;
  reason: string | null;
  status: 'OPEN' | 'PAID' | 'DECLINED' | 'CANCELLED';
  expires_at: Date;
  paid_order_id: string | null;
  closed_at: Date | null;
  created_at: Date;
  expired: boolean;
  payee_name: string;
  payee_number: string;
  payee_business: boolean;
  payer_name: string;
  payer_number: string;
  payer_user_id: string;
  in_flight: boolean;
}

const SELECT = `
  SELECT r.*, r.expires_at <= now() AS expired,
         coalesce(o.trade_name, o.legal_name, cpp.given_name || ' ' || cpp.family_name) AS payee_name,
         pe.account_number AS payee_number, pe.organization_id IS NOT NULL AS payee_business,
         ppp.given_name || ' ' || ppp.family_name AS payer_name, pa.account_number AS payer_number,
         pa.user_id AS payer_user_id,
         EXISTS (SELECT 1 FROM app.payment_orders po
                  WHERE po.payment_request_id = r.id
                    AND po.status IN ('AWAITING_REVIEW', 'AUTHORIZED', 'PROCESSING')) AS in_flight
    FROM app.payment_requests r
    JOIN app.payment_accounts pe ON pe.id = r.payee_account_id
    LEFT JOIN app.organizations o ON o.id = pe.organization_id
    LEFT JOIN app.person_profiles cpp ON cpp.user_id = pe.user_id
    JOIN app.payment_accounts pa ON pa.id = r.payer_account_id
    JOIN app.person_profiles ppp ON ppp.user_id = pa.user_id`;

/** "Awa N." from "Awa Ndiaye"; a business keeps its trade name. */
function shortName(full: string, business: boolean): string {
  if (business) return full;
  const [given, ...rest] = full.split(' ');
  return displayName(given!, rest.join(' ') || '?');
}

/**
 * Payment requests of the AP card (guide p. 10, ADR-0019). The creator and the account to credit
 * come from the session and its rights, never from the body alone; the payer is targeted by AP
 * code. Opening, declining or cancelling a request never moves money; paying it goes through the
 * existing lookup, quote, order, PIN and passkey (POST /beneficiary-lookups with the request id).
 */
@Injectable()
export class PaymentRequestsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly flags: FeatureFlagsService,
    private readonly rateLimit: RateLimitService,
    private readonly audit: AuditService,
  ) {}

  async create(userId: string, input: NewRequest, correlationId: string | null) {
    await this.flags.require('payment_requests_enabled');
    // Every attempt counts, found or not, so the route cannot be used to probe AP codes.
    await this.rateLimit.hit(
      `payment-request:create:${userId}`,
      REQUESTS_POLICY.createsPerHour,
      3600,
    );
    const number = input.payerAccountNumber.replace(/\s+/g, '').toUpperCase();
    if (!isValidAccountNumber(number)) {
      throw new ApiError('VALIDATION_FAILED', 'Invalid account number', {
        fields: ['payer_account_number'],
      });
    }
    const ttl = input.ttlSeconds ?? REQUESTS_POLICY.defaultTtlSeconds;

    const id = await inTransaction(this.pool, async (db) => {
      const payee = await this.payeeAccount(db, userId, input.payeeAccountId);
      if (payee.currency !== input.currency) {
        throw new ApiError('VALIDATION_FAILED', 'Currency does not match the account', {
          fields: ['currency'],
        });
      }
      // The payer: an active personal account, not the creator, who has not blocked the creator.
      // Every reason it cannot be asked gives the same answer as an unknown code.
      const payer = (
        await db.query<{ id: string; user_id: string; currency: string }>(
          `SELECT pa.id, pa.user_id, pa.currency
             FROM app.payment_accounts pa
             JOIN app.users u ON u.id = pa.user_id AND u.status = 'ACTIVE'
            WHERE pa.account_number = $1 AND pa.status = 'ACTIVE' AND pa.user_id <> $2
              AND pa.id <> $3
              AND NOT EXISTS (SELECT 1 FROM app.payment_request_blocks b
                               WHERE b.user_id = pa.user_id AND b.blocked_user_id = $2)`,
          [number, userId, payee.id],
        )
      ).rows[0];
      if (!payer || payer.currency !== payee.currency) {
        throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive payments');
      }
      // Per pair, under a lock so that concurrent creations cannot pass the cap.
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('payment-request:' || $1 || ':' || $2, 0))",
        [userId, payer.id],
      );
      const open = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.payment_requests
          WHERE created_by_user_id = $1 AND payer_account_id = $2 AND status = 'OPEN'
            AND expires_at > now()`,
        [userId, payer.id],
      );
      if (open.rows[0]!.n >= REQUESTS_POLICY.openPerPair) {
        throw new ApiError('RATE_LIMITED', 'Too many open requests to this person', {
          max_open: REQUESTS_POLICY.openPerPair,
        });
      }
      const inserted = await db.query<{ id: string }>(
        `INSERT INTO app.payment_requests (created_by_user_id, payee_account_id, payer_account_id,
           currency, amount_minor, reason, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7)) RETURNING id`,
        [
          userId,
          payee.id,
          payer.id,
          payee.currency,
          input.amountMinor.toString(),
          input.reason ?? null,
          ttl,
        ],
      );
      const requestId = inserted.rows[0]!.id;
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'PAYMENT_REQUEST_CREATED',
          objectType: 'payment_request',
          objectId: requestId,
          correlationId,
        },
        db,
      );
      // The payer is told; the notification carries no amount or name (locked screens).
      await db.query(
        `INSERT INTO app.outbox_events (topic, aggregate_type, aggregate_id, dedupe_key, payload)
         VALUES ('payment_request.received', 'payment_request', $1, $1 || ':received',
                 jsonb_build_object('request_id', $1::text, 'user_id', $2::text))`,
        [requestId, payer.user_id],
      );
      return requestId;
    });
    return this.get(userId, id);
  }

  /** The caller's requests: those they must answer (incoming) or those they made (outgoing). */
  async list(userId: string, box: 'incoming' | 'outgoing', limit: number) {
    const where = box === 'incoming' ? 'pa.user_id = $1' : 'r.created_by_user_id = $1';
    const { rows } = await this.pool.query<RequestRow>(
      `${SELECT} WHERE ${where} ORDER BY r.created_at DESC, r.id DESC LIMIT $2`,
      [userId, limit],
    );
    return { requests: rows.map((r) => this.view(r, userId)) };
  }

  /** Only the creator and the targeted payer see a request; anyone else gets NOT_FOUND. */
  async get(userId: string, id: string) {
    return this.view(await this.findVisible(this.pool, userId, id), userId);
  }

  /** The payer says no. Optionally blocks the creator and reports the request. No money moves. */
  async decline(
    userId: string,
    id: string,
    opts: { block: boolean; report: boolean },
    correlationId: string | null,
  ) {
    await inTransaction(this.pool, async (db) => {
      const r = await this.lockVisible(db, userId, id);
      if (r.payer_user_id !== userId) throw new ApiError('NOT_FOUND', 'Not found');
      if (r.status === 'OPEN' && !r.expired) {
        await this.close(db, r, 'DECLINED');
      } else if (r.status !== 'DECLINED' && !opts.block && !opts.report) {
        throw notOpen(r);
      }
      if (opts.block || opts.report) {
        await db.query(
          `INSERT INTO app.payment_request_blocks (user_id, blocked_user_id, reported, source_request_id)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id, blocked_user_id)
           DO UPDATE SET reported = app.payment_request_blocks.reported OR EXCLUDED.reported`,
          [userId, r.created_by_user_id, opts.report, r.id],
        );
      }
      await this.audit.record(
        {
          actorUserId: userId,
          action: opts.report ? 'PAYMENT_REQUEST_REPORTED' : 'PAYMENT_REQUEST_DECLINED',
          objectType: 'payment_request',
          objectId: r.id,
          correlationId,
          details: { blocked: opts.block || opts.report },
        },
        db,
      );
    });
    return this.get(userId, id);
  }

  /** The creator withdraws an open request. A payment already engaged is never erased. */
  async cancel(userId: string, id: string, correlationId: string | null) {
    await inTransaction(this.pool, async (db) => {
      const r = await this.lockVisible(db, userId, id);
      if (r.created_by_user_id !== userId) throw new ApiError('NOT_FOUND', 'Not found');
      if (r.status === 'CANCELLED') return;
      if (r.status !== 'OPEN' || r.expired) throw notOpen(r);
      await this.close(db, r, 'CANCELLED');
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'PAYMENT_REQUEST_CANCELLED',
          objectType: 'payment_request',
          objectId: r.id,
          correlationId,
        },
        db,
      );
    });
    return this.get(userId, id);
  }

  private async close(db: Queryable, r: RequestRow, status: 'DECLINED' | 'CANCELLED') {
    if (r.in_flight) {
      throw new ApiError('CONFLICT', 'A payment of this request is in progress', {
        reason: 'PAYMENT_IN_PROGRESS',
      });
    }
    await db.query('SAVEPOINT close_request');
    try {
      await db.query(
        `UPDATE app.payment_requests SET status = $2, closed_at = now(), updated_at = now()
          WHERE id = $1`,
        [r.id, status],
      );
    } catch (err) {
      await db.query('ROLLBACK TO SAVEPOINT close_request');
      // The database guard: a payment of this request was engaged meanwhile.
      if ((err as { code?: string }).code === 'AP019') {
        throw new ApiError('CONFLICT', 'A payment of this request is in progress', {
          reason: 'PAYMENT_IN_PROGRESS',
        });
      }
      throw err;
    }
  }

  /** The account to credit: the creator's own, or a business where the creator sells. */
  private async payeeAccount(db: Queryable, userId: string, accountId: string | undefined) {
    const { rows } = await db.query<{ id: string; currency: string }>(
      accountId === undefined
        ? `SELECT pa.id, pa.currency FROM app.payment_accounts pa
            WHERE pa.user_id = $1 AND pa.status = 'ACTIVE' ORDER BY pa.created_at LIMIT 1`
        : `SELECT pa.id, pa.currency FROM app.payment_accounts pa
            WHERE pa.id = $2 AND pa.status = 'ACTIVE'
              AND (pa.user_id = $1 OR EXISTS (
                    SELECT 1 FROM app.organization_memberships m
                      JOIN app.organizations o ON o.id = m.organization_id AND o.status = 'ACTIVE'
                     WHERE m.organization_id = pa.organization_id AND m.user_id = $1
                       AND m.revoked_at IS NULL AND m.role IN ('OWNER', 'MANAGER', 'CASHIER')))`,
      accountId === undefined ? [userId] : [userId, accountId],
    );
    if (!rows[0]) {
      throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot receive a payment request');
    }
    return rows[0];
  }

  private async findVisible(db: Queryable, userId: string, id: string, lock = false) {
    const { rows } = await db.query<RequestRow>(
      `${SELECT} WHERE r.id = $1 AND (r.created_by_user_id = $2 OR pa.user_id = $2)
       ${lock ? 'FOR UPDATE OF r' : ''}`,
      [id, userId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }

  private lockVisible(db: Queryable, userId: string, id: string) {
    return this.findVisible(db, userId, id, true);
  }

  private view(r: RequestRow, userId: string) {
    const incoming = r.payer_user_id === userId;
    // EXPIRED is computed: an open request past its expiry can no longer be paid.
    const status = r.status === 'OPEN' && r.expired ? 'EXPIRED' : r.status;
    return {
      request_id: r.id,
      direction: incoming ? 'INCOMING' : 'OUTGOING',
      status,
      payment_in_progress: r.in_flight,
      amount_minor: r.amount_minor,
      currency: r.currency,
      reason: r.reason,
      // The payer sees who asks (verified name, business or person) and the AP code to credit.
      payee: {
        display_name: shortName(r.payee_name, r.payee_business),
        account_kind: r.payee_business ? 'BUSINESS' : 'PERSONAL',
        account_number_masked: maskAccountNumber(r.payee_number),
      },
      // The creator sees whom they asked, never more than a lookup would show.
      payer: {
        display_name: shortName(r.payer_name, false),
        account_number_masked: maskAccountNumber(r.payer_number),
        ...(incoming ? {} : { ap_code_display: formatAccountNumber(r.payer_number) }),
      },
      paid_order_id: incoming || r.created_by_user_id === userId ? r.paid_order_id : null,
      expires_at: r.expires_at.toISOString(),
      created_at: r.created_at.toISOString(),
      closed_at: r.closed_at?.toISOString() ?? null,
    };
  }
}

function notOpen(r: RequestRow): ApiError {
  return new ApiError('CONFLICT', 'This payment request is no longer open', {
    reason: 'REQUEST_NOT_PAYABLE',
    request_status: r.status === 'OPEN' && r.expired ? 'EXPIRED' : r.status,
  });
}

import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { PAYMENTS_POLICY } from '../payments/payments.policy.js';
import { PG_POOL } from '../tokens.js';
import { ApiError } from './api-error.js';
import type { Queryable } from './audit.service.js';
import { inTransaction } from './db.js';
import { sha256Hex, stableStringify } from './stable-json.js';

export interface StoredResponse {
  status: number;
  body: unknown;
}

const KEY = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * Idempotency-Key handling (spec ch. 14, 18). The key is bound to the user, the route and a
 * fingerprint of the request; it lives in PostgreSQL, not in a cache.
 * - same key, same request, finished: the stored response is replayed, nothing runs again;
 * - same key, different request: IDEMPOTENCY_CONFLICT;
 * - same key while the first call still runs: CONFLICT (retry later with the same key);
 * - a call that failed may be retried with the same key and runs again. Financial effects stay
 *   single by construction (order state, ledger reference), not by this table alone.
 */
@Injectable()
export class IdempotencyService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async run(
    input: { userId: string; route: string; key: string | undefined; fingerprint: unknown },
    fn: () => Promise<StoredResponse>,
  ): Promise<StoredResponse> {
    const key = input.key?.trim();
    if (!key || !KEY.test(key)) {
      throw new ApiError('VALIDATION_FAILED', 'An Idempotency-Key header is required', {
        fields: ['Idempotency-Key'],
      });
    }
    const requestHash = sha256Hex(stableStringify(input.fingerprint));
    const replay = await this.claim(input.userId, input.route, key, requestHash);
    if (replay) return replay;

    let response: StoredResponse;
    try {
      response = await fn();
    } catch (err) {
      await this.pool.query(
        `UPDATE app.idempotency_keys SET status = 'FAILED', updated_at = now()
          WHERE user_id = $1 AND route = $2 AND key = $3`,
        [input.userId, input.route, key],
      );
      throw err;
    }
    await this.pool.query(
      `UPDATE app.idempotency_keys
          SET status = 'COMPLETED', response_status = $4, response_body = $5, updated_at = now()
        WHERE user_id = $1 AND route = $2 AND key = $3`,
      [input.userId, input.route, key, response.status, JSON.stringify(response.body)],
    );
    return response;
  }

  /** A repeated request that ran nothing (dashboard, ADR-0025): the route and the time only. */
  private async absorbed(db: Queryable, route: string, outcome: 'REPLAYED' | 'IN_PROGRESS') {
    await db.query('INSERT INTO app.idempotency_replays (route, outcome) VALUES ($1, $2)', [
      route,
      outcome,
    ]);
  }

  /** Returns a stored response to replay, or undefined when the caller now owns the key. */
  private async claim(
    userId: string,
    route: string,
    key: string,
    requestHash: string,
  ): Promise<StoredResponse | undefined> {
    const lock = PAYMENTS_POLICY.idempotencyLockSeconds;
    const inserted = await this.pool.query(
      `INSERT INTO app.idempotency_keys (user_id, route, key, request_hash, status, locked_until)
       VALUES ($1, $2, $3, $4, 'IN_PROGRESS', now() + make_interval(secs => $5))
       ON CONFLICT DO NOTHING`,
      [userId, route, key, requestHash, lock],
    );
    if (inserted.rowCount === 1) return undefined;

    return inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<{
        request_hash: string;
        status: 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
        response_status: number | null;
        response_body: unknown;
        locked: boolean;
      }>(
        `SELECT request_hash, status, response_status, response_body, locked_until > now() AS locked
           FROM app.idempotency_keys WHERE user_id = $1 AND route = $2 AND key = $3 FOR UPDATE`,
        [userId, route, key],
      );
      const row = rows[0]!;
      if (row.request_hash !== requestHash) {
        throw new ApiError(
          'IDEMPOTENCY_CONFLICT',
          'This Idempotency-Key was already used with a different request',
        );
      }
      if (row.status === 'COMPLETED') {
        await this.absorbed(db, route, 'REPLAYED');
        return { status: row.response_status!, body: row.response_body };
      }
      if (row.status === 'IN_PROGRESS' && row.locked) {
        // Counted outside this transaction, which the refusal rolls back.
        await this.absorbed(this.pool, route, 'IN_PROGRESS');
        throw new ApiError('CONFLICT', 'The same request is still being processed');
      }
      await db.query(
        `UPDATE app.idempotency_keys
            SET status = 'IN_PROGRESS', locked_until = now() + make_interval(secs => $4), updated_at = now()
          WHERE user_id = $1 AND route = $2 AND key = $3`,
        [userId, route, key, lock],
      );
      return undefined;
    });
  }
}

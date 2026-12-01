import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { inTransaction } from '../common/db.js';
import { PG_POOL } from '../tokens.js';
import { displayName, maskAccountNumber } from './beneficiaries.service.js';
import { PAYMENTS_POLICY } from './payments.policy.js';

export interface FavoriteSource {
  beneficiaryLookupId?: string | undefined;
  orderId?: string | undefined;
  nickname?: string | undefined;
}

interface FavoriteRow {
  id: string;
  nickname: string | null;
  created_at: Date;
  account_number: string;
  currency: string;
  given_name: string;
  family_name: string;
  available: boolean;
}

const FAVORITE_SELECT = `
  SELECT f.id, f.nickname, f.created_at, pa.account_number, pa.currency, pp.given_name, pp.family_name,
         (pa.status = 'ACTIVE' AND u.status = 'ACTIVE') AS available
    FROM app.favorites f
    JOIN app.payment_accounts pa ON pa.id = f.payee_account_id
    JOIN app.users u ON u.id = pa.user_id
    JOIN app.person_profiles pp ON pp.user_id = pa.user_id`;

/**
 * Favorites (spec ch. 3 "Envoyer propose un favori"). A favorite is only created from the
 * customer's own beneficiary lookup or completed payment, so it never reveals an account the
 * customer did not already reach. Sending to a favorite still goes through a lookup and a quote.
 * Favorites are people: merchants and billers are reached by their QR, link or reference.
 */
@Injectable()
export class FavoritesService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async list(userId: string) {
    const { rows } = await this.pool.query<FavoriteRow>(
      `${FAVORITE_SELECT} WHERE f.user_id = $1 ORDER BY f.created_at DESC, f.id DESC`,
      [userId],
    );
    return { favorites: rows.map(view) };
  }

  /** Returns the favorite and whether it was created now (201) or already existed (200). */
  async add(userId: string, src: FavoriteSource): Promise<{ created: boolean; favorite: object }> {
    return inTransaction(this.pool, async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('favorites:' || $1, 0))", [
        userId,
      ]);
      const payee = src.beneficiaryLookupId
        ? await db.query<{ payee_account_id: string }>(
            `SELECT payee_account_id FROM app.beneficiary_lookups
              WHERE id = $1 AND requester_user_id = $2 AND payee_account_id IS NOT NULL
                AND source = 'ACCOUNT_NUMBER'`,
            [src.beneficiaryLookupId, userId],
          )
        : await db.query<{ payee_account_id: string }>(
            `SELECT payee_account_id FROM app.payment_orders
              WHERE id = $1 AND user_id = $2 AND status = 'COMPLETED'
                AND operation_type = 'INTERNAL_TRANSFER'`,
            [src.orderId, userId],
          );
      const payeeAccountId = payee.rows[0]?.payee_account_id;
      if (!payeeAccountId) throw new ApiError('NOT_FOUND', 'Not found');

      const existing = await db.query<{ id: string }>(
        'SELECT id FROM app.favorites WHERE user_id = $1 AND payee_account_id = $2',
        [userId, payeeAccountId],
      );
      let id = existing.rows[0]?.id;
      const created = !id;
      if (!id) {
        const count = await db.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM app.favorites WHERE user_id = $1',
          [userId],
        );
        if (count.rows[0]!.n >= PAYMENTS_POLICY.maxFavorites) {
          throw new ApiError('CONFLICT', 'Too many favorites', {
            max: PAYMENTS_POLICY.maxFavorites,
          });
        }
        const inserted = await db.query<{ id: string }>(
          `INSERT INTO app.favorites (user_id, payee_account_id, nickname) VALUES ($1, $2, $3)
           RETURNING id`,
          [userId, payeeAccountId, src.nickname ?? null],
        );
        id = inserted.rows[0]!.id;
      }
      const { rows } = await db.query<FavoriteRow>(`${FAVORITE_SELECT} WHERE f.id = $1`, [id]);
      return { created, favorite: view(rows[0]!) };
    });
  }

  /** Only the personal label changes; the account it points to never does. */
  async rename(userId: string, favoriteId: string, nickname: string | null) {
    const { rowCount } = await this.pool.query(
      'UPDATE app.favorites SET nickname = $3 WHERE id = $1 AND user_id = $2',
      [favoriteId, userId, nickname],
    );
    if (rowCount !== 1) throw new ApiError('NOT_FOUND', 'Not found');
    const { rows } = await this.pool.query<FavoriteRow>(`${FAVORITE_SELECT} WHERE f.id = $1`, [
      favoriteId,
    ]);
    return view(rows[0]!);
  }

  async remove(userId: string, favoriteId: string): Promise<void> {
    const { rowCount } = await this.pool.query(
      'DELETE FROM app.favorites WHERE id = $1 AND user_id = $2',
      [favoriteId, userId],
    );
    if (rowCount !== 1) throw new ApiError('NOT_FOUND', 'Not found');
  }
}

function view(r: FavoriteRow) {
  return {
    favorite_id: r.id,
    nickname: r.nickname,
    display_name: displayName(r.given_name, r.family_name),
    // The customer already used this number (lookup or payment); the app needs it to send again.
    account_number: r.account_number,
    account_number_masked: maskAccountNumber(r.account_number),
    currency: r.currency,
    // Whether the account can receive now; never why not.
    available: r.available,
    created_at: r.created_at.toISOString(),
  };
}

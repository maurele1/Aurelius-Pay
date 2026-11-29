import type pg from 'pg';

/**
 * Ends payment reviews that were not decided before their funds hold expired: the hold is released
 * and the order becomes EXPIRED (REVIEW_TIMEOUT), in one database transaction (ADR-0004).
 * Returns the number of orders expired.
 */
export async function expireReviewOrders(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ n: number }>('SELECT app.expire_review_orders(NULL) AS n');
  return rows[0]?.n ?? 0;
}

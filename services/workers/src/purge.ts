import type pg from 'pg';

/** Deletes short-lived rows that are no longer of any use (rate windows, old passkey challenges). */
export async function purgeExpired(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ n: number }>('SELECT app.purge_expired() AS n');
  return rows[0]!.n;
}

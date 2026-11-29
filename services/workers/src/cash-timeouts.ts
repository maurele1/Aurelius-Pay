import type pg from 'pg';

/**
 * PLACEHOLDER (Phase 6 decision 5, spec ch. 27 "temporisations"): a delivery started and neither
 * declared nor reported after this delay is treated as uncertain. Logged in docs/decisions.
 */
export const CASH_DELIVERY_UNCERTAIN_AFTER_SECONDS = 30 * 60;

/**
 * Cash withdrawal time-outs (ADR-0009), each in one database transaction:
 *  - a withdrawal not accepted before its code expires: the reservation is released;
 *  - a delivery left in progress: the operation becomes DISPUTED and a case is opened. Nothing is
 *    refunded and nothing is handed out again; the funds stay reserved until the case is decided.
 */
export async function runCashTimeouts(
  pool: pg.Pool,
  afterSeconds = CASH_DELIVERY_UNCERTAIN_AFTER_SECONDS,
): Promise<{ expired: number; disputed: number }> {
  const expired = await pool.query<{ n: number }>('SELECT app.expire_cash_withdrawals(NULL) AS n');
  const disputed = await pool.query<{ n: number }>(
    'SELECT app.flag_uncertain_cash_deliveries($1) AS n',
    [afterSeconds],
  );
  return { expired: expired.rows[0]?.n ?? 0, disputed: disputed.rows[0]?.n ?? 0 };
}

import type pg from 'pg';

/** PLACEHOLDER (ADR-0015, Phase 8 decision 6): 00:30 Douala time, items due within 2 days. */
export const LEDGER_CHECK = {
  timeZone: 'Africa/Douala',
  localTime: '00:30',
  dueInterval: '2 days',
} as const;

/** The Douala date and time of `now` as YYYY-MM-DD and HH:MM. */
export function doualaClock(now: Date): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: LEDGER_CHECK.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}

/** The business day a check run at `now` covers, or null before the check time (00:30). */
export function dueBusinessDate(now: Date): string | null {
  const { date, time } = doualaClock(now);
  if (time < LEDGER_CHECK.localTime) return null;
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * The daily ledger check (spec ch. 15 "arrêté quotidien"): the projection against the journal,
 * balanced transactions, no negative holder balance, and the trial balance. Each discrepancy is an
 * item for FINANCE and an alert; nothing is corrected. Runs once per business date, so calling it
 * every minute after 00:30 is harmless.
 */
export async function runLedgerCheck(
  pool: pg.Pool,
  now: Date = new Date(),
): Promise<{ business_date: string; status: string; findings: number } | null> {
  const businessDate = dueBusinessDate(now);
  if (!businessDate) return null;
  const { rows } = await pool.query<{ business_date: string; status: string; findings: number }>(
    `SELECT business_date::text, status, findings FROM app.run_ledger_check($1::date, $2::interval)`,
    [businessDate, LEDGER_CHECK.dueInterval],
  );
  return rows[0] ?? null;
}

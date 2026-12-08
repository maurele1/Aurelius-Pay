import type pg from 'pg';

/**
 * PLACEHOLDER (ADR-0015, Phase 8 decision 6): 00:30 local time, items due within 2 days. The time
 * zone is the accounting time zone in app.platform_settings (ADR-0026), read at each run.
 */
export const LEDGER_CHECK = {
  localTime: '00:30',
  dueInterval: '2 days',
} as const;

/** The local date and time of `now` in `timeZone`, as YYYY-MM-DD and HH:MM. */
export function localClock(now: Date, timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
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
export function dueBusinessDate(now: Date, timeZone: string): string | null {
  const { date, time } = localClock(now, timeZone);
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
  const tz = await pool.query<{ tz: string }>('SELECT app.accounting_time_zone() AS tz');
  const businessDate = dueBusinessDate(now, tz.rows[0]!.tz);
  if (!businessDate) return null;
  const { rows } = await pool.query<{ business_date: string; status: string; findings: number }>(
    `SELECT business_date::text, status, findings FROM app.run_ledger_check($1::date, $2::interval)`,
    [businessDate, LEDGER_CHECK.dueInterval],
  );
  return rows[0] ?? null;
}

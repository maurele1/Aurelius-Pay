import type pg from 'pg';

/**
 * PLACEHOLDER (Phase 7 plan, logged in docs/decisions): a contribution is reminded this many days
 * before its due date. It becomes LATE the day after its due date.
 */
export const GROUP_REMINDER_DAYS = 2;

/**
 * Tontine calls, reminders and lateness (ADR-0012), in one database transaction: a notification
 * when a round opens, a reminder before its due date, LATE (visible to the group) after it.
 * Nothing here ever debits a member (TC-D08): only the member's own PIN pays a contribution.
 */
export async function runGroupSchedules(
  pool: pg.Pool,
  reminderDays = GROUP_REMINDER_DAYS,
): Promise<{ called: number; reminded: number; late: number }> {
  const { rows } = await pool.query<{ called: number; reminded: number; late: number }>(
    'SELECT * FROM app.run_group_schedules($1)',
    [reminderDays],
  );
  return rows[0] ?? { called: 0, reminded: 0, late: 0 };
}

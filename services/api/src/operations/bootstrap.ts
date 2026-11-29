import type pg from 'pg';
import type { AppEnv } from '../config.js';
import { createStaffLink, createStaffMember } from './staff.js';

/**
 * The first two access administrators (Phase 8 plan, decision 2). Runs as the schema owner from
 * the command line, never through the API: the database refuses a role without an approved
 * request from the application role. Refused in production and once an administrator exists.
 * Two at once, so that every later request has a second person to approve it.
 */
export async function bootstrapAccessAdmins(
  client: pg.ClientBase,
  appEnv: AppEnv,
  names: readonly [string, string],
): Promise<Array<{ display_name: string; code: string; expires_at: string }>> {
  if (appEnv === 'production') {
    throw new Error('ops:bootstrap is refused when APP_ENV=production');
  }
  const [a, b] = names.map((n) => n.trim());
  if (!a || !b || a.length < 2 || b.length < 2 || a.length > 80 || b.length > 80 || a === b) {
    throw new Error('Two different names (2 to 80 characters) are required');
  }
  await client.query('BEGIN');
  try {
    // Serializes two bootstraps started at once.
    await client.query('LOCK TABLE app.staff_role_grants IN SHARE ROW EXCLUSIVE MODE');
    const { rowCount } = await client.query(
      `SELECT 1 FROM app.staff_role_grants g JOIN app.staff_members m ON m.user_id = g.staff_user_id
        WHERE g.role = 'ACCESS_ADMIN' AND g.revoked_at IS NULL AND m.status <> 'SUSPENDED'`,
    );
    if (rowCount) throw new Error('An access administrator already exists: use the portal');
    const out = [];
    for (const name of [a, b]) {
      const userId = await createStaffMember(client, {
        displayName: name,
        language: 'fr',
        customerUserId: null,
      });
      await client.query(
        `INSERT INTO app.staff_role_grants (staff_user_id, role) VALUES ($1, 'ACCESS_ADMIN')`,
        [userId],
      );
      await client.query(
        `INSERT INTO app.audit_events (actor_user_id, action, object_type, object_id, details)
         VALUES (NULL, 'STAFF_BOOTSTRAPPED', 'staff_member', $1, '{"role":"ACCESS_ADMIN"}')`,
        [userId],
      );
      const link = await createStaffLink(client, userId, null);
      out.push({ display_name: name, code: link.code, expires_at: link.expires_at });
    }
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

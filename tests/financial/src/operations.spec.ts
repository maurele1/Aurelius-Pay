import { inject, afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../../../services/api/src/database/database.module.js';
import { bearer, signUpActive, useApi } from '../../e2e/src/harness.js';
import {
  bootstrapAdmins,
  decide,
  enrollStaff,
  opsRequest,
  type StaffUser,
} from '../../e2e/src/ops-harness.js';

/**
 * Phase 8 part 1 (ADR-0013): the database refuses what the API refuses, even to a direct SQL
 * attempt with the application role, and concurrent approvals have one effect.
 */
const { ctx, http } = useApi();
const app = createPool({ databaseUrl: inject('databaseUrl'), databaseRole: 'aurelius_app' });
let admins: [StaffUser, StaffUser];
let third: StaffUser;

beforeAll(async () => {
  admins = await bootstrapAdmins(http, ctx.owner);
  third = await enrollStaff(http, admins, ['ACCESS_ADMIN']);
});
afterAll(async () => {
  await app.end();
});

const refused = (sql: string, params: unknown[], pattern: RegExp) =>
  expect(app.query(sql, params)).rejects.toThrow(pattern);

describe('database guards (application role)', () => {
  it('no role without an approved request, no deletion, no self-approval', async () => {
    const support = await enrollStaff(http, admins, ['SUPPORT']);
    await refused(
      `INSERT INTO app.staff_role_grants (staff_user_id, role) VALUES ($1, 'ACCESS_ADMIN')`,
      [support.userId],
      /APPROVAL_REQUIRED/,
    );
    // An approved request about someone else does not grant this person a role.
    const other = await ctx.owner.query<{ id: string }>(
      `SELECT id FROM app.ops_requests WHERE status = 'APPROVED' AND subject_user_id <> $1 LIMIT 1`,
      [support.userId],
    );
    await refused(
      `INSERT INTO app.staff_role_grants (staff_user_id, role, granted_by_request) VALUES ($1, 'FINANCE', $2)`,
      [support.userId, other.rows[0]!.id],
      /APPROVAL_REQUIRED/,
    );
    await refused('DELETE FROM app.staff_role_grants', [], /permission denied/);
    await refused('DELETE FROM app.ops_requests', [], /permission denied/);
    await refused('DELETE FROM app.staff_members', [], /permission denied/);
    await refused('UPDATE app.staff_access_log SET purpose = $1', ['X_Y_Z'], /permission denied/);

    const created = await opsRequest(http, admins[0], {
      kind: 'ROLE_GRANT',
      reason: 'Test direct',
      staff_user_id: support.userId,
      role: 'COMPLIANCE',
    }).expect(201);
    const id = created.body.request_id as string;
    await refused(
      `UPDATE app.ops_requests SET status = 'APPROVED', decided_by = initiated_by, decided_at = now() WHERE id = $1`,
      [id],
      /SELF_APPROVAL/,
    );
    await refused(
      `UPDATE app.ops_requests SET status = 'APPROVED', decided_by = subject_user_id, decided_at = now() WHERE id = $1`,
      [id],
      /SELF_APPROVAL|ROLE_REQUIRED/,
    );
    // A staff member without the approver role cannot decide either.
    await refused(
      `UPDATE app.ops_requests SET status = 'APPROVED', decided_by = $2, decided_at = now() WHERE id = $1`,
      [id, (await enrollStaff(http, admins, ['FINANCE'])).userId],
      /ROLE_REQUIRED/,
    );
    await refused(
      `UPDATE app.ops_requests SET payload = '{"role":"FINANCE"}' WHERE id = $1`,
      [id],
      /REQUEST_IMMUTABLE/,
    );
    await refused(
      `INSERT INTO app.staff_role_grants (staff_user_id, role, granted_by_request) VALUES ($1, 'AUDITOR', $2)`,
      [support.userId, id],
      /APPROVAL_REQUIRED/,
    );
  });

  it('a staff user never has money, an organization role or another app’s session', async () => {
    const customer = await signUpActive(http);
    await refused(
      `UPDATE app.payment_accounts SET user_id = $1 WHERE id = $2`,
      [admins[0].userId, customer.accountId],
      /STAFF_SEPARATION/,
    );
    await refused(
      `UPDATE app.users SET kind = 'PERSON' WHERE id = $1`,
      [admins[0].userId],
      /STAFF_SEPARATION/,
    );
    const cred = await ctx.owner.query<{ id: string; user_id: string }>(
      `SELECT d.id, d.user_id FROM app.device_credentials d JOIN app.users u ON u.id = d.user_id
        WHERE u.kind = 'PERSON' LIMIT 1`,
    );
    await refused(
      `INSERT INTO app.sessions (user_id, credential_id, family_id, access_hash, access_expires_at,
                                 refresh_hash, refresh_expires_at, authenticated_at, audience)
       VALUES ($1, $2, gen_random_uuid(), md5(random()::text), now(), md5(random()::text), now(), now(), 'OPERATIONS')`,
      [cred.rows[0]!.user_id, cred.rows[0]!.id],
      /STAFF_SEPARATION/,
    );
    await refused(
      `INSERT INTO app.device_links (user_id, audience, code_hash, expires_at)
       VALUES ($1, 'OPERATIONS', md5(random()::text), now() + interval '1 hour')`,
      [admins[0].userId],
      /APPROVAL_REQUIRED/,
    );
  });
});

describe('concurrent approvals', () => {
  it('two administrators approving the same request at once: one effect', async () => {
    const staff = await enrollStaff(http, admins, ['SUPPORT']);
    const created = await opsRequest(http, admins[0], {
      kind: 'ROLE_GRANT',
      reason: 'Course',
      staff_user_id: staff.userId,
      role: 'COMPLIANCE',
    }).expect(201);
    const results = await Promise.all([
      decide(http, admins[1], created.body.request_id),
      decide(http, third, created.body.request_id),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const grants = await ctx.owner.query(
      `SELECT 1 FROM app.staff_role_grants WHERE staff_user_id = $1 AND role = 'COMPLIANCE'`,
      [staff.userId],
    );
    expect(grants.rowCount).toBe(1);
  });

  it('two administrator removals approved at once never leave fewer than two', async () => {
    // Three administrators: removing one is allowed, removing two is not.
    const r1 = await opsRequest(http, admins[0], {
      kind: 'ROLE_REVOKE',
      reason: 'Rotation un',
      staff_user_id: third.userId,
      role: 'ACCESS_ADMIN',
    }).expect(201);
    const r2 = await opsRequest(http, third, {
      kind: 'ROLE_REVOKE',
      reason: 'Rotation deux',
      staff_user_id: admins[0].userId,
      role: 'ACCESS_ADMIN',
    }).expect(201);
    // The same administrator, concerned by neither, approves both at the same moment.
    const results = await Promise.all([
      decide(http, admins[1], r1.body.request_id),
      decide(http, admins[1], r2.body.request_id),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.body.error.details.reason).toBe('LAST_ADMINS');
    const n = await ctx.owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.staff_role_grants g JOIN app.staff_members m ON m.user_id = g.staff_user_id
        WHERE g.role = 'ACCESS_ADMIN' AND g.revoked_at IS NULL AND m.status = 'ACTIVE'`,
    );
    expect(n.rows[0]!.n).toBe(2);
    await http().get('/v1/ops/me').set(bearer(admins[1].accessToken)).expect(200);
  });
});

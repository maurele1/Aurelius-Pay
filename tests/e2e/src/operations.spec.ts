import { beforeAll, describe, expect, it } from 'vitest';
import { bootstrapAccessAdmins } from '../../../services/api/src/operations/bootstrap.js';
import { StaffAccessService } from '../../../services/api/src/operations/staff-access.service.js';
import { bearer, login, signUpActive, useApi } from './harness.js';
import {
  bootstrapAdmins,
  decide,
  enroll,
  enrollStaff,
  OPS_ORIGIN,
  opsRequest,
  type StaffUser,
} from './ops-harness.js';

/** Phase 8 part 1 (ADR-0013): staff, their roles and the two-person requests. */
const { ctx, http } = useApi();
let admins: [StaffUser, StaffUser];

beforeAll(async () => {
  admins = await bootstrapAdmins(http, ctx.owner);
});

async function opsLogin(staff: StaffUser, origin = OPS_ORIGIN) {
  const opts = await http().post('/v1/auth/passkeys/login-options').expect(200);
  return http()
    .post('/v1/auth/passkeys/login')
    .send({
      challenge_id: opts.body.challenge_id,
      credential: staff.authenticator.assert(opts.body.options, { origin }),
    });
}

describe('bootstrap', () => {
  it('created two administrators; a second run and production are refused', async () => {
    const me = await http().get('/v1/ops/me').set(bearer(admins[0].accessToken)).expect(200);
    expect(me.body.roles).toEqual(['ACCESS_ADMIN']);
    expect(me.body.simulation).toBe(true);
    const client = await ctx.owner.connect();
    try {
      await expect(bootstrapAccessAdmins(client, 'test', ['C', 'Dd'])).rejects.toThrow(
        /Two different names/,
      );
      await expect(bootstrapAccessAdmins(client, 'test', ['Admin C', 'Admin D'])).rejects.toThrow(
        /already exists/,
      );
      await expect(
        bootstrapAccessAdmins(client, 'production', ['Admin C', 'Admin D']),
      ).rejects.toThrow(/production/);
    } finally {
      client.release();
    }
  });

  it('an enrollment code works once', async () => {
    const created = await opsRequest(http, admins[0], {
      kind: 'STAFF_ENROLLMENT',
      reason: 'Renfort support',
      display_name: 'Support Une',
      roles: ['SUPPORT'],
    }).expect(201);
    const approved = await decide(http, admins[1], created.body.request_id).expect(201);
    const code = approved.body.enrollment_code as string;
    expect(code).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
    await enroll(http, code);
    await http().post('/v1/auth/device-links/redeem').send({ code }).expect(401);
    // Never stored, never shown again.
    const again = await http()
      .get(`/v1/ops/requests/${created.body.request_id}`)
      .set(bearer(admins[0].accessToken))
      .expect(200);
    expect(JSON.stringify(again.body)).not.toContain(code);
  });
});

describe('staff and people never cross', () => {
  it('a staff passkey opens the operations portal only, a customer passkey never opens it', async () => {
    await opsLogin(admins[0]).then((r) => expect(r.status).toBe(200));
    // The same staff passkey from the customer app's origin: refused.
    await opsLogin(admins[0], 'http://localhost:8081').then((r) => expect(r.status).toBe(401));
    const customer = await signUpActive(http);
    const opts = await http().post('/v1/auth/passkeys/login-options').expect(200);
    await http()
      .post('/v1/auth/passkeys/login')
      .send({
        challenge_id: opts.body.challenge_id,
        credential: customer.authenticator.assert(opts.body.options, { origin: OPS_ORIGIN }),
      })
      .expect(401);
    // Each session opens its own routes only.
    await http().get('/v1/ops/me').set(bearer(customer.accessToken)).expect(403);
    await http().get('/v1/accounts').set(bearer(admins[0].accessToken)).expect(403);
    await login(http, customer.authenticator);
  });
});

describe('two-person requests', () => {
  it('the initiator cannot approve; another administrator does, and only then the role exists', async () => {
    const created = await opsRequest(http, admins[0], {
      kind: 'STAFF_ENROLLMENT',
      reason: 'Nouvelle analyste fraude',
      display_name: 'Fraude Une',
      roles: ['FRAUD', 'SUPPORT'],
    }).expect(201);
    expect(created.body).toMatchObject({
      status: 'PENDING',
      can_decide: false,
      can_cancel: true,
      approver_role: 'ACCESS_ADMIN',
    });
    const self = await decide(http, admins[0], created.body.request_id);
    expect(self.status).toBe(403);
    expect(self.body.error.details.reason).toBe('SELF_APPROVAL');
    const roles = await ctx.owner.query(
      'SELECT 1 FROM app.staff_role_grants WHERE staff_user_id = $1',
      [created.body.subject.staff_user_id],
    );
    expect(roles.rowCount).toBe(0);

    const list = await http()
      .get('/v1/ops/requests?status=PENDING')
      .set(bearer(admins[1].accessToken))
      .expect(200);
    const seen = list.body.requests.find(
      (r: { request_id: string }) => r.request_id === created.body.request_id,
    );
    expect(seen.can_decide).toBe(true);

    const ok = await decide(http, admins[1], created.body.request_id).expect(201);
    expect(ok.body.status).toBe('APPROVED');
    await decide(http, admins[1], created.body.request_id).expect(409);
    const analyst = await enroll(http, ok.body.enrollment_code);
    const me = await http().get('/v1/ops/me').set(bearer(analyst.accessToken)).expect(200);
    expect(me.body.roles).toEqual(['FRAUD', 'SUPPORT']);
    // Not an access administrator: no staff list, no requests.
    await http().get('/v1/ops/staff').set(bearer(analyst.accessToken)).expect(403);
    await opsRequest(http, analyst, {
      kind: 'ROLE_GRANT',
      reason: 'Je veux plus',
      staff_user_id: analyst.userId,
      role: 'FINANCE',
    }).expect(403);
  });

  it('refuses the role combinations of spec ch. 4', async () => {
    for (const roles of [
      ['AUDITOR', 'SUPPORT'],
      ['ACCESS_ADMIN', 'FINANCE'],
      ['ACCESS_ADMIN', 'FRAUD'],
    ]) {
      const r = await opsRequest(http, admins[0], {
        kind: 'STAFF_ENROLLMENT',
        reason: 'Combinaison interdite',
        display_name: 'Personne X',
        roles,
      });
      expect(r.status).toBe(400);
      expect(r.body.error.details.reason).toBe('ROLE_CONFLICT');
    }
  });

  it('nobody prepares or approves a request about themselves', async () => {
    const r = await opsRequest(http, admins[0], {
      kind: 'ROLE_GRANT',
      reason: 'Pour moi-même',
      staff_user_id: admins[0].userId,
      role: 'SUPPORT',
    });
    expect(r.status).toBe(403);
    expect(r.body.error.details.reason).toBe('SELF_REQUEST');
  });

  it('keeps at least two access administrators', async () => {
    const r = await opsRequest(http, admins[0], {
      kind: 'ROLE_REVOKE',
      reason: 'Départ',
      staff_user_id: admins[1].userId,
      role: 'ACCESS_ADMIN',
    });
    expect(r.status).toBe(409);
    expect(r.body.error.details.reason).toBe('LAST_ADMINS');
  });

  it('a refused enrollment leaves the person out, with no code', async () => {
    const created = await opsRequest(http, admins[0], {
      kind: 'STAFF_ENROLLMENT',
      reason: 'Candidat',
      display_name: 'Candidat Refusé',
      roles: ['SUPPORT'],
    }).expect(201);
    const no = await decide(http, admins[1], created.body.request_id, 'REJECT').expect(201);
    expect(no.body.status).toBe('REJECTED');
    expect(no.body.enrollment_code).toBeUndefined();
    const m = await ctx.owner.query('SELECT status FROM app.staff_members WHERE user_id = $1', [
      created.body.subject.staff_user_id,
    ]);
    expect(m.rows[0].status).toBe('SUSPENDED');
  });

  it('a suspension ends the sessions and the passkey at once', async () => {
    const support = await enrollStaff(http, admins, ['SUPPORT']);
    await http().get('/v1/ops/me').set(bearer(support.accessToken)).expect(200);
    const created = await opsRequest(http, admins[0], {
      kind: 'STAFF_SUSPEND',
      reason: 'Fin de mission',
      staff_user_id: support.userId,
    }).expect(201);
    await decide(http, admins[1], created.body.request_id).expect(201);
    await http().get('/v1/ops/me').set(bearer(support.accessToken)).expect(401);
    await opsLogin(support).then((r) => expect(r.status).toBe(401));
    await http().post('/v1/auth/refresh').send({ refresh_token: support.refreshToken }).expect(401);
  });

  it('a role grant and a revocation each need the second person', async () => {
    const staff = await enrollStaff(http, admins, ['SUPPORT']);
    const grant = await opsRequest(http, admins[1], {
      kind: 'ROLE_GRANT',
      reason: 'Renfort conformité',
      staff_user_id: staff.userId,
      role: 'COMPLIANCE',
    }).expect(201);
    await decide(http, admins[0], grant.body.request_id).expect(201);
    let me = await http().get('/v1/ops/me').set(bearer(staff.accessToken)).expect(200);
    expect(me.body.roles).toEqual(['COMPLIANCE', 'SUPPORT']);
    const revoke = await opsRequest(http, admins[0], {
      kind: 'ROLE_REVOKE',
      reason: 'Fin du renfort',
      staff_user_id: staff.userId,
      role: 'COMPLIANCE',
    }).expect(201);
    await decide(http, admins[1], revoke.body.request_id).expect(201);
    me = await http().get('/v1/ops/me').set(bearer(staff.accessToken)).expect(200);
    expect(me.body.roles).toEqual(['SUPPORT']);
  });

  it('the initiator may cancel a pending request; nobody else may', async () => {
    const created = await opsRequest(http, admins[0], {
      kind: 'STAFF_ENROLLMENT',
      reason: 'Finalement non',
      display_name: 'Annulé',
      roles: ['SUPPORT'],
    }).expect(201);
    await http()
      .post(`/v1/ops/requests/${created.body.request_id}/cancel`)
      .set(bearer(admins[1].accessToken))
      .expect(404);
    const c = await http()
      .post(`/v1/ops/requests/${created.body.request_id}/cancel`)
      .set(bearer(admins[0].accessToken))
      .expect(200);
    expect(c.body.status).toBe('CANCELLED');
    await decide(http, admins[1], created.body.request_id).expect(409);
  });

  it('an expired request is not approved', async () => {
    const created = await opsRequest(http, admins[0], {
      kind: 'STAFF_ENROLLMENT',
      reason: 'Oubliée',
      display_name: 'Expirée',
      roles: ['SUPPORT'],
    }).expect(201);
    const c = await ctx.owner.connect();
    try {
      await c.query("SET session_replication_role = 'replica'");
      await c.query(
        "UPDATE app.ops_requests SET expires_at = now() - interval '1 second' WHERE id = $1",
        [created.body.request_id],
      );
    } finally {
      await c.query("SET session_replication_role = 'origin'");
      c.release();
    }
    const r = await decide(http, admins[1], created.body.request_id);
    expect(r.status).toBe(409);
    expect(r.body.error.details.reason).toBe('REQUEST_EXPIRED');
  });
});

describe('operations sessions', () => {
  it('every request and approval needs a passkey check from the last 5 minutes', async () => {
    const session = await opsLogin(admins[0]).then((r) => r.body);
    const fresh = session.access_token as string;
    await ctx.owner.query(
      "UPDATE app.sessions SET authenticated_at = now() - interval '6 minutes' WHERE id = $1",
      [session.session_id],
    );
    const r = await http()
      .post('/v1/ops/requests')
      .set(bearer(fresh))
      .send({ kind: 'STAFF_SUSPEND', reason: 'Test récent', staff_user_id: admins[1].userId });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('ADDITIONAL_VERIFICATION_REQUIRED');
    // Reading still works.
    await http().get('/v1/ops/me').set(bearer(fresh)).expect(200);
  });

  it('ends 15 minutes after the last activity and 8 hours after the login', async () => {
    const s = await opsLogin(admins[1]).then((r) => r.body);
    expect(Date.parse(s.refresh_expires_at) - Date.now()).toBeLessThanOrEqual(15 * 60 * 1000);
    await ctx.owner.query(
      "UPDATE app.sessions SET authenticated_at = now() - interval '9 hours' WHERE id = $1",
      [s.session_id],
    );
    await http().post('/v1/auth/refresh').send({ refresh_token: s.refresh_token }).expect(401);
  });
});

describe('customer data', () => {
  it('a staff member never opens their own customer account; every opening is logged', async () => {
    const own = await signUpActive(http);
    const other = await signUpActive(http);
    const staff = await enrollStaff(http, admins, ['SUPPORT'], {
      customer_account_number: own.accountNumber,
    });
    const ids = await ctx.owner.query<{ id: string }>(
      `SELECT pa.user_id AS id FROM app.payment_accounts pa WHERE pa.id = ANY($1::uuid[])
        ORDER BY array_position($1::uuid[], pa.id)`,
      [[own.accountId, other.accountId]],
    );
    const access = ctx.app.get(StaffAccessService);
    const input = { caseType: 'DISPUTE', caseId: 'case-1', purpose: 'CASE_REVIEW' };
    await expect(
      access.open(ctx.owner, {
        staffUserId: staff.userId,
        subjectUserId: ids.rows[0]!.id,
        ...input,
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { reason: 'OWN_ACCOUNT' } });
    await access.open(ctx.owner, {
      staffUserId: staff.userId,
      subjectUserId: ids.rows[1]!.id,
      ...input,
    });
    const log = await ctx.owner.query(
      'SELECT case_type, case_id, purpose FROM app.staff_access_log WHERE staff_user_id = $1',
      [staff.userId],
    );
    expect(log.rows).toEqual([{ case_type: 'DISPUTE', case_id: 'case-1', purpose: 'CASE_REVIEW' }]);
    // The same customer account cannot be linked to a second staff member.
    const twice = await opsRequest(http, admins[0], {
      kind: 'STAFF_ENROLLMENT',
      reason: 'Doublon',
      display_name: 'Doublon',
      roles: ['SUPPORT'],
      customer_account_number: own.accountNumber,
    });
    expect(twice.status).toBe(409);
    expect(twice.body.error.details.reason).toBe('CUSTOMER_ALREADY_LINKED');
  });

  it('staff can read who is staff; the list carries no customer data', async () => {
    const list = await http().get('/v1/ops/staff').set(bearer(admins[0].accessToken)).expect(200);
    expect(list.body.staff.length).toBeGreaterThanOrEqual(2);
    const text = JSON.stringify(list.body);
    expect(text).not.toMatch(/APCM\d/);
    expect(text).not.toContain('customer_user_id');
  });
});

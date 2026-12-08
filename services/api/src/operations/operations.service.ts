import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { SessionService } from '../access/session.service.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction, isUniqueViolation } from '../common/db.js';
import { PG_POOL } from '../tokens.js';
import { CasesService, type CaseRequestInput } from './cases.service.js';
import { type Circuit, CircuitsService } from './circuits.service.js';
import { CountriesAdminService, type CountrySettings } from './countries-admin.service.js';
import {
  FundingMethodsAdminService,
  type FundingMethodSettings,
} from './funding-methods-admin.service.js';
import { FinanceService, type FinanceRequestInput, isFinanceRequest } from './finance.service.js';
import { OPERATIONS_POLICY } from './operations.policy.js';
import { createStaffLink, createStaffMember, roleConflict, type StaffRole } from './staff.js';

export type RequestKind =
  | 'STAFF_ENROLLMENT'
  | 'ROLE_GRANT'
  | 'ROLE_REVOKE'
  | 'STAFF_SUSPEND'
  | 'RECOVERY_APPROVAL'
  | 'DISPUTE_CREDIT'
  | 'FEE_RULE_CHANGE'
  | 'TAX_RULE_CHANGE'
  | 'ADJUSTMENT'
  | 'RECONCILIATION_CLOSE'
  | 'CIRCUIT_REOPEN'
  | 'COUNTRY_CHANGE'
  | 'FUNDING_METHOD_CHANGE';

export type RequestInput =
  | {
      kind: 'STAFF_ENROLLMENT';
      reason: string;
      display_name: string;
      roles: StaffRole[];
      language: 'fr' | 'en';
      customer_account_number?: string | undefined;
    }
  | { kind: 'ROLE_GRANT' | 'ROLE_REVOKE'; reason: string; staff_user_id: string; role: StaffRole }
  | { kind: 'STAFF_SUSPEND'; reason: string; staff_user_id: string }
  | CaseRequestInput
  | FinanceRequestInput
  | { kind: 'CIRCUIT_REOPEN'; reason: string; circuit: Circuit }
  | { kind: 'COUNTRY_CHANGE'; reason: string; country: CountrySettings }
  | { kind: 'FUNDING_METHOD_CHANGE'; reason: string; funding_method: FundingMethodSettings };

interface Staff {
  user_id: string;
  display_name: string;
  status: 'PENDING_PASSKEY' | 'ACTIVE' | 'SUSPENDED';
  roles: StaffRole[];
}

interface RequestRow {
  id: string;
  kind: RequestKind;
  payload: Record<string, unknown>;
  reason: string;
  initiated_by: string;
  subject_user_id: string | null;
  case_id: string | null;
  customer_user_id: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED' | 'EXPIRED';
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  expires_at: Date;
  created_at: Date;
}

/** Who approves each kind of request (same table as app.ops_request_role). */
const REQUEST_ROLE: Record<RequestKind, StaffRole> = {
  STAFF_ENROLLMENT: 'ACCESS_ADMIN',
  ROLE_GRANT: 'ACCESS_ADMIN',
  ROLE_REVOKE: 'ACCESS_ADMIN',
  STAFF_SUSPEND: 'ACCESS_ADMIN',
  RECOVERY_APPROVAL: 'COMPLIANCE',
  DISPUTE_CREDIT: 'FINANCE',
  FEE_RULE_CHANGE: 'FINANCE',
  TAX_RULE_CHANGE: 'COMPLIANCE',
  ADJUSTMENT: 'FINANCE',
  RECONCILIATION_CLOSE: 'FINANCE',
  // Stopping takes one person (FRAUD or FINANCE); reopening takes two (ADR-0024).
  CIRCUIT_REOPEN: 'FRAUD',
  // A country is prepared by COMPLIANCE and approved by FINANCE (ADR-0027).
  COUNTRY_CHANGE: 'FINANCE',
  // A funding method is prepared by COMPLIANCE and approved by FINANCE (ADR-0028).
  FUNDING_METHOD_CHANGE: 'FINANCE',
};
/** Who prepares each kind (same table as app.ops_request_initiator_role). */
const INITIATOR_ROLE: Record<RequestKind, StaffRole> = {
  ...REQUEST_ROLE,
  RECOVERY_APPROVAL: 'SUPPORT',
  DISPUTE_CREDIT: 'SUPPORT',
  TAX_RULE_CHANGE: 'FINANCE',
  CIRCUIT_REOPEN: 'FINANCE',
  COUNTRY_CHANGE: 'COMPLIANCE',
  FUNDING_METHOD_CHANGE: 'COMPLIANCE',
};
const CASE_KINDS: readonly RequestKind[] = ['RECOVERY_APPROVAL', 'DISPUTE_CREDIT'];
const FINANCE_KINDS: readonly RequestKind[] = [
  'FEE_RULE_CHANGE',
  'TAX_RULE_CHANGE',
  'ADJUSTMENT',
  'RECONCILIATION_CLOSE',
];
/** The queue a request's case belongs to. */
const REQUEST_CASE_TYPE: Partial<Record<RequestKind, string>> = {
  RECOVERY_APPROVAL: 'RECOVERY',
  DISPUTE_CREDIT: 'DISPUTE',
  ADJUSTMENT: 'RECONCILIATION',
  RECONCILIATION_CLOSE: 'RECONCILIATION',
};
/** Who may read the staff list: access administrators and auditors. */
const READERS: readonly StaffRole[] = ['ACCESS_ADMIN', 'AUDITOR'];

/** The kinds of request a staff member sees: those they prepare or approve; auditors see all. */
function visibleKinds(roles: readonly StaffRole[]): RequestKind[] {
  return (Object.keys(REQUEST_ROLE) as RequestKind[]).filter(
    (k) =>
      roles.includes('AUDITOR') ||
      roles.includes(REQUEST_ROLE[k]) ||
      roles.includes(INITIATOR_ROLE[k]),
  );
}

/**
 * The operations staff and the two-person requests that change their access (spec ch. 4,
 * ADR-0013). One staff member prepares a request, another approves it; the effect is applied in
 * the approval's transaction, and the database refuses a role that no approved request grants.
 */
@Injectable()
export class OperationsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly cases: CasesService,
    private readonly finance: FinanceService,
    private readonly circuits: CircuitsService,
    private readonly countries: CountriesAdminService,
    private readonly fundingMethods: FundingMethodsAdminService,
  ) {}

  async me(userId: string) {
    const me = await this.staff(this.pool, userId);
    if (!me || me.status !== 'ACTIVE') throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    return {
      staff_user_id: me.user_id,
      display_name: me.display_name,
      roles: me.roles,
      simulation: true,
    };
  }

  async listStaff(userId: string) {
    await this.requireRole(this.pool, userId, READERS);
    const { rows } = await this.pool.query<{
      user_id: string;
      display_name: string;
      status: Staff['status'];
      roles: StaffRole[];
      linked: boolean;
      created_at: Date;
      activated_at: Date | null;
    }>(
      `SELECT m.user_id, m.display_name, m.status, m.customer_user_id IS NOT NULL AS linked,
              m.created_at, m.activated_at,
              coalesce(array_agg(g.role ORDER BY g.role) FILTER (WHERE g.id IS NOT NULL), '{}') AS roles
         FROM app.staff_members m
         LEFT JOIN app.staff_role_grants g ON g.staff_user_id = m.user_id AND g.revoked_at IS NULL
        GROUP BY m.user_id ORDER BY m.display_name`,
    );
    return {
      staff: rows.map((r) => ({
        staff_user_id: r.user_id,
        display_name: r.display_name,
        status: r.status,
        roles: r.roles,
        is_me: r.user_id === userId,
        linked_customer: r.linked,
        created_at: r.created_at.toISOString(),
        activated_at: r.activated_at?.toISOString() ?? null,
      })),
    };
  }

  async createRequest(userId: string, input: RequestInput, correlationId: string | null) {
    await this.expireStale();
    return inTransaction(this.pool, async (db) => {
      await this.requireRole(db, userId, [INITIATOR_ROLE[input.kind]]);
      let subject: string | null = null;
      let payload: Record<string, unknown>;
      let caseId: string | null = null;
      let customerUserId: string | null = null;
      if (input.kind === 'RECOVERY_APPROVAL' || input.kind === 'DISPUTE_CREDIT') {
        ({ caseId, customerUserId, payload } = await this.cases.prepareRequest(db, userId, input));
      } else if (isFinanceRequest(input)) {
        ({ caseId, customerUserId, payload } = await this.finance.prepare(db, userId, input));
      } else if (input.kind === 'CIRCUIT_REOPEN') {
        ({ payload } = await this.circuits.prepareReopen(db, input.circuit));
      } else if (input.kind === 'COUNTRY_CHANGE') {
        ({ payload } = await this.countries.prepare(db, input.country));
      } else if (input.kind === 'FUNDING_METHOD_CHANGE') {
        ({ payload } = await this.fundingMethods.prepare(db, input.funding_method));
      } else if (input.kind === 'STAFF_ENROLLMENT') {
        const roles = [...new Set(input.roles)];
        const conflict = roleConflict(roles);
        if (conflict) throw roleConflictError(conflict);
        const customerUserId = input.customer_account_number
          ? await this.customerOf(db, input.customer_account_number)
          : null;
        // The future staff member exists from now on, without any role and unable to sign in,
        // until the request is approved (then they get a code) or refused (then suspended).
        subject = await createStaffMember(db, {
          displayName: input.display_name,
          language: input.language,
          customerUserId,
        });
        payload = { display_name: input.display_name, roles, linked_customer: !!customerUserId };
      } else {
        const target = await this.staff(db, input.staff_user_id);
        if (!target) throw new ApiError('NOT_FOUND', 'Not found');
        if (target.user_id === userId) {
          throw new ApiError('PERMISSION_DENIED', 'Not about yourself', { reason: 'SELF_REQUEST' });
        }
        if (target.status === 'SUSPENDED') {
          throw new ApiError('CONFLICT', 'This staff member is suspended', {
            reason: 'STAFF_SUSPENDED',
          });
        }
        subject = target.user_id;
        if (input.kind === 'ROLE_GRANT') {
          if (target.roles.includes(input.role)) {
            throw new ApiError('CONFLICT', 'Role already held', { reason: 'ROLE_ALREADY_HELD' });
          }
          const conflict = roleConflict([...target.roles, input.role]);
          if (conflict) throw roleConflictError(conflict);
          payload = { role: input.role };
        } else if (input.kind === 'ROLE_REVOKE') {
          if (!target.roles.includes(input.role)) {
            throw new ApiError('CONFLICT', 'Role not held', { reason: 'ROLE_NOT_HELD' });
          }
          if (input.role === 'ACCESS_ADMIN') await this.keepTwoAdmins(db, false);
          payload = { role: input.role };
        } else {
          if (target.roles.includes('ACCESS_ADMIN')) await this.keepTwoAdmins(db, false);
          payload = {};
        }
      }
      const { rows } = await db
        .query<RequestRow>(
          `INSERT INTO app.ops_requests (kind, payload, reason, initiated_by, subject_user_id, expires_at,
                                         case_id, customer_user_id)
           VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6), $7, $8)
           RETURNING *`,
          [
            input.kind,
            JSON.stringify(payload),
            input.reason,
            userId,
            subject,
            OPERATIONS_POLICY.requestTtlSeconds,
            caseId,
            customerUserId,
          ],
        )
        .catch((err: unknown) => {
          if (
            isUniqueViolation(err, 'ops_requests_one_pending_per_case') ||
            isUniqueViolation(err, 'ops_requests_one_pending_resolution') ||
            isUniqueViolation(err, 'ops_requests_one_pending_reopen') ||
            isUniqueViolation(err, 'ops_requests_one_pending_country') ||
            isUniqueViolation(err, 'ops_requests_one_pending_funding_method')
          ) {
            throw new ApiError('CONFLICT', 'A request is already pending on this case', {
              reason: 'REQUEST_PENDING',
            });
          }
          throw err;
        });
      const request = rows[0]!;
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'OPS_REQUEST_CREATED',
          objectType: 'ops_request',
          objectId: request.id,
          correlationId,
          details: { kind: input.kind },
        },
        db,
      );
      return this.view(db, request, userId);
    });
  }

  async listRequests(userId: string, status?: RequestRow['status']) {
    await this.expireStale();
    const kinds = await this.visibleKinds(userId);
    const { rows } = await this.pool.query<RequestRow>(
      `SELECT * FROM app.ops_requests WHERE ($1::text IS NULL OR status = $1) AND kind = ANY($2)
        ORDER BY created_at DESC LIMIT 200`,
      [status ?? null, kinds],
    );
    const out = [];
    for (const r of rows) out.push(await this.view(this.pool, r, userId));
    return { requests: out };
  }

  async getRequest(userId: string, id: string) {
    await this.expireStale();
    const kinds = await this.visibleKinds(userId);
    const r = await this.pool.query<RequestRow>('SELECT * FROM app.ops_requests WHERE id = $1', [
      id,
    ]);
    if (!r.rows[0] || !kinds.includes(r.rows[0].kind)) throw new ApiError('NOT_FOUND', 'Not found');
    return this.view(this.pool, r.rows[0], userId);
  }

  /**
   * Approves or rejects. Never the initiator nor the person concerned (the database checks it
   * too). An approved enrollment returns its one-time code in this answer only.
   */
  async decide(
    userId: string,
    id: string,
    decision: 'APPROVE' | 'REJECT',
    note: string | undefined,
    correlationId: string | null,
  ) {
    await this.expireStale();
    return inTransaction(this.pool, async (db) => {
      // Decisions are rare: they run one at a time, so that effects touching the same people
      // (two removals of administrators, for example) never interleave or deadlock.
      await db.query(`SELECT pg_advisory_xact_lock(hashtext('app.ops_requests.decide'))`);
      const { rows } = await db.query<RequestRow>(
        'SELECT * FROM app.ops_requests WHERE id = $1 FOR UPDATE',
        [id],
      );
      const r = rows[0];
      if (!r) throw new ApiError('NOT_FOUND', 'Not found');
      await this.requireRole(db, userId, [REQUEST_ROLE[r.kind]]);
      if (r.status !== 'PENDING') {
        throw new ApiError('CONFLICT', 'This request is already decided', {
          reason: r.status === 'EXPIRED' ? 'REQUEST_EXPIRED' : 'REQUEST_DECIDED',
        });
      }
      if (r.initiated_by === userId || r.subject_user_id === userId) {
        throw new ApiError('PERMISSION_DENIED', 'You cannot decide this request', {
          reason: 'SELF_APPROVAL',
        });
      }
      if (await this.ownCustomer(db, userId, r.customer_user_id)) {
        throw new ApiError('PERMISSION_DENIED', 'Not your own customer account', {
          reason: 'OWN_ACCOUNT',
        });
      }
      let code: { code: string; expires_at: string } | undefined;
      if (decision === 'APPROVE') {
        await this.markDecided(db, r.id, 'APPROVED', userId, note);
        const applied = await this.apply(db, { ...r, decided_by: userId });
        code = applied.code;
        await db.query('UPDATE app.ops_requests SET result = $2 WHERE id = $1', [
          r.id,
          JSON.stringify(applied.result),
        ]);
      } else {
        await this.markDecided(db, r.id, 'REJECTED', userId, note);
        if (r.kind === 'STAFF_ENROLLMENT') await this.suspendPending(db, r.subject_user_id!);
      }
      await this.audit.record(
        {
          actorUserId: userId,
          action: decision === 'APPROVE' ? 'OPS_REQUEST_APPROVED' : 'OPS_REQUEST_REJECTED',
          objectType: 'ops_request',
          objectId: r.id,
          correlationId,
          details: { kind: r.kind },
        },
        db,
      );
      const fresh = await db.query<RequestRow>('SELECT * FROM app.ops_requests WHERE id = $1', [
        r.id,
      ]);
      const view = await this.view(db, fresh.rows[0]!, userId);
      return code
        ? { ...view, enrollment_code: code.code, enrollment_code_expires_at: code.expires_at }
        : view;
    });
  }

  async cancel(userId: string, id: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<RequestRow>(
        'SELECT * FROM app.ops_requests WHERE id = $1 FOR UPDATE',
        [id],
      );
      const r = rows[0];
      if (!r || r.initiated_by !== userId) throw new ApiError('NOT_FOUND', 'Not found');
      if (r.status !== 'PENDING') {
        throw new ApiError('CONFLICT', 'This request is already decided', {
          reason: 'REQUEST_DECIDED',
        });
      }
      await this.markDecided(db, r.id, 'CANCELLED', userId, undefined);
      if (r.kind === 'STAFF_ENROLLMENT') await this.suspendPending(db, r.subject_user_id!);
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'OPS_REQUEST_CANCELLED',
          objectType: 'ops_request',
          objectId: r.id,
          correlationId,
        },
        db,
      );
      const fresh = await db.query<RequestRow>('SELECT * FROM app.ops_requests WHERE id = $1', [
        r.id,
      ]);
      return this.view(db, fresh.rows[0]!, userId);
    });
  }

  // ---- effects, in the approval's transaction ----

  private async apply(
    db: Queryable,
    r: RequestRow,
  ): Promise<{ result: Record<string, unknown>; code?: { code: string; expires_at: string } }> {
    if (CASE_KINDS.includes(r.kind)) return { result: await this.cases.applyRequest(db, r) };
    if (FINANCE_KINDS.includes(r.kind)) return { result: await this.finance.apply(db, r) };
    if (r.kind === 'CIRCUIT_REOPEN') return { result: await this.circuits.applyReopen(db, r) };
    if (r.kind === 'COUNTRY_CHANGE') return { result: await this.countries.apply(db, r) };
    if (r.kind === 'FUNDING_METHOD_CHANGE') {
      return { result: await this.fundingMethods.apply(db, r) };
    }
    const subject = r.subject_user_id!;
    const target = await this.staff(db, subject, true);
    if (r.kind === 'STAFF_ENROLLMENT') {
      if (target?.status !== 'PENDING_PASSKEY') {
        throw new ApiError('CONFLICT', 'This enrollment can no longer be approved', {
          reason: 'STAFF_SUSPENDED',
        });
      }
      for (const role of r.payload['roles'] as StaffRole[]) {
        await db.query(
          `INSERT INTO app.staff_role_grants (staff_user_id, role, granted_by_request) VALUES ($1, $2, $3)`,
          [subject, role, r.id],
        );
      }
      const link = await createStaffLink(db, subject, r.id);
      return {
        result: { device_link_id: link.device_link_id, code_expires_at: link.expires_at },
        code: { code: link.code, expires_at: link.expires_at },
      };
    }
    if (!target || target.status === 'SUSPENDED') {
      throw new ApiError('CONFLICT', 'This staff member is suspended', {
        reason: 'STAFF_SUSPENDED',
      });
    }
    const role = r.payload['role'] as StaffRole | undefined;
    if (r.kind === 'ROLE_GRANT') {
      if (target.roles.includes(role!)) {
        throw new ApiError('CONFLICT', 'Role already held', { reason: 'ROLE_ALREADY_HELD' });
      }
      const conflict = roleConflict([...target.roles, role!]);
      if (conflict) throw roleConflictError(conflict);
      await db.query(
        `INSERT INTO app.staff_role_grants (staff_user_id, role, granted_by_request) VALUES ($1, $2, $3)`,
        [subject, role, r.id],
      );
      return { result: { role } };
    }
    if (r.kind === 'ROLE_REVOKE') {
      if (!target.roles.includes(role!)) {
        throw new ApiError('CONFLICT', 'Role not held', { reason: 'ROLE_NOT_HELD' });
      }
      if (role === 'ACCESS_ADMIN') await this.keepTwoAdmins(db, true);
      await db.query(
        `UPDATE app.staff_role_grants SET revoked_at = now(), revoked_by_request = $3
          WHERE staff_user_id = $1 AND role = $2 AND revoked_at IS NULL`,
        [subject, role, r.id],
      );
      return { result: { role } };
    }
    // STAFF_SUSPEND: roles revoked, sessions ended and pending codes cancelled, at once.
    if (target.roles.includes('ACCESS_ADMIN')) await this.keepTwoAdmins(db, true);
    await db.query(
      `UPDATE app.staff_role_grants SET revoked_at = now(), revoked_by_request = $2
        WHERE staff_user_id = $1 AND revoked_at IS NULL`,
      [subject, r.id],
    );
    await db.query(
      `UPDATE app.staff_members SET status = 'SUSPENDED', suspended_at = now() WHERE user_id = $1`,
      [subject],
    );
    await this.sessions.revokeAllForUser(db, subject, 'STAFF_SUSPENDED');
    await db.query(
      `UPDATE app.device_links SET cancelled_at = now()
        WHERE user_id = $1 AND completed_at IS NULL AND cancelled_at IS NULL`,
      [subject],
    );
    return { result: {} };
  }

  /**
   * Two-person approvals need two administrators: removing one is refused while only two are
   * active. The grants are locked so that two such removals cannot both pass.
   */
  private async keepTwoAdmins(db: Queryable, lock: boolean) {
    const { rows } = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM (
         SELECT g.staff_user_id FROM app.staff_role_grants g
           JOIN app.staff_members m ON m.user_id = g.staff_user_id
          WHERE g.role = 'ACCESS_ADMIN' AND g.revoked_at IS NULL AND m.status = 'ACTIVE'
          ${lock ? 'FOR UPDATE OF g' : ''}) a`,
    );
    if (Number(rows[0]!.n) <= OPERATIONS_POLICY.minAccessAdmins) {
      throw new ApiError('CONFLICT', 'At least two access administrators must remain', {
        reason: 'LAST_ADMINS',
      });
    }
  }

  private async markDecided(
    db: Queryable,
    id: string,
    status: 'APPROVED' | 'REJECTED' | 'CANCELLED',
    userId: string,
    note: string | undefined,
  ) {
    await db.query(
      `UPDATE app.ops_requests SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4
        WHERE id = $1`,
      [id, status, userId, note ?? null],
    );
  }

  private async suspendPending(db: Queryable, userId: string) {
    await db.query(
      `UPDATE app.staff_members SET status = 'SUSPENDED', suspended_at = now()
        WHERE user_id = $1 AND status = 'PENDING_PASSKEY'`,
      [userId],
    );
  }

  /** Pending requests past their date become EXPIRED (an enrollment's person stays out). */
  private async expireStale() {
    await inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<{ kind: RequestKind; subject_user_id: string | null }>(
        `UPDATE app.ops_requests SET status = 'EXPIRED', decided_at = now()
          WHERE status = 'PENDING' AND expires_at <= now()
          RETURNING kind, subject_user_id`,
      );
      for (const r of rows) {
        if (r.kind === 'STAFF_ENROLLMENT' && r.subject_user_id) {
          await this.suspendPending(db, r.subject_user_id);
        }
      }
    });
  }

  // ---- reads ----

  private async staff(db: Queryable, userId: string, lock = false): Promise<Staff | undefined> {
    const { rows } = await db.query<Omit<Staff, 'roles'>>(
      `SELECT user_id, display_name, status FROM app.staff_members WHERE user_id = $1
        ${lock ? 'FOR UPDATE' : ''}`,
      [userId],
    );
    if (!rows[0]) return undefined;
    const roles = await db.query<{ role: StaffRole }>(
      `SELECT role FROM app.staff_role_grants WHERE staff_user_id = $1 AND revoked_at IS NULL
        ORDER BY role`,
      [userId],
    );
    return { ...rows[0], roles: roles.rows.map((x) => x.role) };
  }

  private async visibleKinds(userId: string): Promise<RequestKind[]> {
    const me = await this.staff(this.pool, userId);
    const kinds = me?.status === 'ACTIVE' ? visibleKinds(me.roles) : [];
    if (kinds.length === 0) throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    return kinds;
  }

  private async ownCustomer(db: Queryable, userId: string, customer: string | null) {
    if (!customer) return false;
    const { rowCount } = await db.query(
      'SELECT 1 FROM app.staff_members WHERE user_id = $1 AND customer_user_id = $2',
      [userId, customer],
    );
    return rowCount === 1;
  }

  private async requireRole(db: Queryable, userId: string, roles: readonly StaffRole[]) {
    const me = await this.staff(db, userId);
    if (!me || me.status !== 'ACTIVE' || !me.roles.some((r) => roles.includes(r))) {
      throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    }
    return me;
  }

  private async customerOf(db: Queryable, accountNumber: string): Promise<string> {
    const { rows } = await db.query<{ user_id: string }>(
      `SELECT pa.user_id FROM app.account_numbers an
         JOIN app.payment_accounts pa ON pa.id = an.payment_account_id
        WHERE an.account_number = $1 AND pa.user_id IS NOT NULL`,
      [accountNumber.replace(/\s+/g, '').toUpperCase()],
    );
    if (!rows[0]) {
      throw new ApiError('VALIDATION_FAILED', 'Unknown customer account', {
        reason: 'CUSTOMER_NOT_FOUND',
      });
    }
    const taken = await db.query('SELECT 1 FROM app.staff_members WHERE customer_user_id = $1', [
      rows[0].user_id,
    ]);
    if (taken.rowCount) {
      throw new ApiError('CONFLICT', 'This customer is already linked to a staff member', {
        reason: 'CUSTOMER_ALREADY_LINKED',
      });
    }
    return rows[0].user_id;
  }

  private async view(db: Queryable, r: RequestRow, userId: string) {
    const names = await db.query<{ user_id: string; display_name: string }>(
      `SELECT user_id, display_name FROM app.staff_members WHERE user_id = ANY($1::uuid[])`,
      [[r.initiated_by, r.decided_by, r.subject_user_id].filter((x): x is string => !!x)],
    );
    const name = new Map(names.rows.map((n) => [n.user_id, n.display_name]));
    const person = (id: string | null) =>
      id ? { staff_user_id: id, display_name: name.get(id) ?? '', is_me: id === userId } : null;
    const approver = REQUEST_ROLE[r.kind];
    const mayDecide =
      r.status === 'PENDING' &&
      r.initiated_by !== userId &&
      r.subject_user_id !== userId &&
      (await this.staff(db, userId))?.roles.includes(approver) === true &&
      !(await this.ownCustomer(db, userId, r.customer_user_id));
    return {
      request_id: r.id,
      kind: r.kind,
      status: r.status,
      reason: r.reason,
      payload: r.payload,
      subject: person(r.subject_user_id),
      case:
        r.case_id === null ? null : { case_type: REQUEST_CASE_TYPE[r.kind]!, case_id: r.case_id },
      initiated_by: person(r.initiated_by)!,
      decided_by: person(r.decided_by),
      decided_at: r.decided_at?.toISOString() ?? null,
      decision_note: r.decision_note,
      approver_role: approver,
      can_decide: mayDecide,
      can_cancel: r.status === 'PENDING' && r.initiated_by === userId,
      expires_at: r.expires_at.toISOString(),
      created_at: r.created_at.toISOString(),
    };
  }
}

function roleConflictError(reason: string) {
  return new ApiError('VALIDATION_FAILED', 'These roles cannot be held together', {
    reason: 'ROLE_CONFLICT',
    conflict: reason,
  });
}

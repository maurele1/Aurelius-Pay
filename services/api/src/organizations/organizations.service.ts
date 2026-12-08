import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { SIMULATED_LEGAL_ENTITY } from '../accounts/accounts.policy.js';
import { CountriesService } from '../accounts/countries.service.js';
import { AccountsService } from '../accounts/accounts.service.js';
import { formatAccountNumber } from '../accounts/account-number.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction, isUniqueViolation } from '../common/db.js';
import { displayName } from '../payments/beneficiaries.service.js';
import { PG_POOL } from '../tokens.js';
import { KybConnector } from './kyb.connector.js';
import { can, canManageRole, type OrgPermission, type OrgRole } from './roles.js';

export interface OrganizationInput {
  legalName: string;
  tradeName?: string | undefined;
  registrationNumber: string;
  country: string;
  address: string;
}

export interface Membership {
  id: string;
  userId: string;
  organizationId: string;
  role: OrgRole;
  locationId: string | null;
  orgStatus: string;
}

interface OrgRow {
  id: string;
  legal_name: string;
  trade_name: string | null;
  registration_number: string;
  country: string;
  address: string;
  status: string;
  kyb_status: string;
  kyb_simulation: boolean;
  activated_at: Date | null;
  created_at: Date;
  account_id: string | null;
  account_number: string | null;
  currency: string | null;
}

const ORG_COLUMNS = 'o.*, pa.id AS account_id, pa.account_number, pa.currency';
const ORG_SELECT = `
  SELECT ${ORG_COLUMNS}
    FROM app.organizations o
    LEFT JOIN app.payment_accounts pa ON pa.organization_id = o.id`;

/**
 * Organizations and their members (spec ch. 4, 8). Every read and write goes through
 * `require()`: no membership looks exactly like a missing organization (404), a membership
 * without the right permission is refused (403).
 */
@Injectable()
export class OrganizationsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly accounts: AccountsService,
    private readonly kyb: KybConnector,
    private readonly audit: AuditService,
    private readonly countries: CountriesService,
  ) {}

  async create(userId: string, input: OrganizationInput, correlationId: string | null) {
    const opening = await this.countries.opening(input.country);
    if (!opening) {
      throw new ApiError('VALIDATION_FAILED', 'Organizations cannot be opened in this country', {
        fields: ['country'],
      });
    }
    // Only a person whose own identity is verified (active account) can open a business.
    const person = await this.pool.query(
      `SELECT 1 FROM app.payment_accounts pa JOIN app.users u ON u.id = pa.user_id
        WHERE pa.user_id = $1 AND pa.status = 'ACTIVE' AND u.status = 'ACTIVE'`,
      [userId],
    );
    if (!person.rowCount) {
      throw new ApiError('IDENTITY_REQUIRED', 'Verify your own identity before opening a business');
    }
    const kyb = await this.kyb.check(input);

    return inTransaction(this.pool, async (db) => {
      const inserted = await db
        .query<{ id: string }>(
          `INSERT INTO app.organizations (legal_name, trade_name, registration_number, country, address,
                                          kyb_status, kyb_simulation, created_by_user_id, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
                   CASE WHEN $6 = 'REJECTED' THEN 'REJECTED' ELSE 'VERIFICATION_PENDING' END)
           RETURNING id`,
          [
            input.legalName,
            input.tradeName ?? null,
            input.registrationNumber,
            input.country,
            input.address,
            kyb.status,
            kyb.simulation,
            userId,
          ],
        )
        .catch((err: unknown) => {
          if (isUniqueViolation(err, 'organizations_country_registration_number_key')) {
            throw new ApiError('CONFLICT', 'This organization is already registered');
          }
          throw err;
        });
      const orgId = inserted.rows[0]!.id;
      await db.query(
        `INSERT INTO app.organization_memberships (organization_id, user_id, role, granted_by_user_id)
         VALUES ($1, $2, 'OWNER', $2)`,
        [orgId, userId],
      );
      if (kyb.status === 'VERIFIED') await this.activate(db, orgId, userId, correlationId);
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'ORGANIZATION_CREATED',
          objectType: 'organization',
          objectId: orgId,
          correlationId,
          details: { kyb_status: kyb.status, simulation: kyb.simulation },
        },
        db,
      );
      return this.view(db, orgId, 'OWNER');
    });
  }

  /**
   * A verified business gets its account and becomes ACTIVE: right after a VERIFIED check, or when
   * compliance approves a check left PENDING (ADR-0014). The caller holds the organization row.
   */
  async activate(db: Queryable, orgId: string, actorUserId: string, correlationId: string | null) {
    const org = (
      await db.query<{ country: string }>('SELECT country FROM app.organizations WHERE id = $1', [
        orgId,
      ])
    ).rows[0]!;
    const opening = await this.countries.opening(org.country, db);
    if (!opening) throw new ApiError('CONFLICT', 'Organizations cannot be opened in this country');
    await this.accounts.openBusinessAccount(
      db,
      {
        organizationId: orgId,
        country: org.country,
        currency: opening.currency,
        legalEntity: SIMULATED_LEGAL_ENTITY,
        actorUserId,
      },
      correlationId,
    );
    await db.query(
      `UPDATE app.organizations SET status = 'ACTIVE', activated_at = now() WHERE id = $1`,
      [orgId],
    );
  }

  async listMine(userId: string) {
    const { rows } = await this.pool.query<OrgRow & { role: OrgRole; location_id: string | null }>(
      `SELECT ${ORG_COLUMNS}, m.role, m.location_id
         FROM app.organizations o
         LEFT JOIN app.payment_accounts pa ON pa.organization_id = o.id
         JOIN app.organization_memberships m ON m.organization_id = o.id
                                            AND m.user_id = $1 AND m.revoked_at IS NULL
       ORDER BY o.created_at`,
      [userId],
    );
    return {
      organizations: rows.map((r) => ({
        ...orgView(r, can(r.role, 'org.balance')),
        my_role: r.role,
      })),
    };
  }

  async get(userId: string, orgId: string) {
    const m = await this.require(userId, orgId, 'org.profile');
    return this.view(this.pool, orgId, m.role);
  }

  async balance(userId: string, orgId: string) {
    await this.require(userId, orgId, 'org.balance');
    const { rows } = await this.pool.query<{ id: string }>(
      'SELECT id FROM app.payment_accounts WHERE organization_id = $1',
      [orgId],
    );
    if (!rows[0]) throw new ApiError('IDENTITY_REQUIRED', 'The organization is not verified yet');
    return this.accounts.balanceOfAccount(rows[0].id);
  }

  /**
   * The caller's active membership, or NOT_FOUND (not a member, unknown organization, or left);
   * PERMISSION_DENIED when the role does not allow `permission`.
   */
  async require(
    userId: string,
    orgId: string,
    permission: OrgPermission,
    db: Queryable = this.pool,
  ): Promise<Membership> {
    const { rows } = await db.query<{
      id: string;
      role: OrgRole;
      location_id: string | null;
      status: string;
    }>(
      `SELECT m.id, m.role, m.location_id, o.status
         FROM app.organization_memberships m JOIN app.organizations o ON o.id = m.organization_id
        WHERE m.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL`,
      [orgId, userId],
    );
    const r = rows[0];
    if (!r) {
      await this.refused(userId, 'organization', orgId, orgId);
      throw new ApiError('NOT_FOUND', 'Not found');
    }
    if (!can(r.role, permission)) throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    return {
      id: r.id,
      userId,
      organizationId: orgId,
      role: r.role,
      locationId: r.location_id,
      orgStatus: r.status,
    };
  }

  /**
   * A security event for a refused request on another organization's object (spec ch. 25 TC-A03).
   * The caller still gets the same 404 as for a missing object. Written outside the caller's
   * transaction, so the refusal that follows does not roll it back. `exists` lets the security
   * team tell a probe of a real organization from a mistyped id.
   */
  async refused(userId: string, objectType: string, objectId: string, orgId: string) {
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM app.organizations WHERE id::text = $1',
      [orgId],
    );
    await this.audit.record({
      actorUserId: userId,
      action: 'ORG_ACCESS_REFUSED',
      objectType,
      objectId,
      correlationId: null,
      details: { organization_id: orgId, exists: (rowCount ?? 0) > 0 },
    });
  }

  /** Writes need a verified, active organization. */
  requireActive(m: Membership): void {
    if (m.orgStatus !== 'ACTIVE') {
      throw new ApiError('ACCOUNT_RESTRICTED', 'The organization is not active');
    }
  }

  // ------------------------------------------------------------------------------------------
  // Members
  // ------------------------------------------------------------------------------------------

  async listMembers(userId: string, orgId: string, includeRevoked: boolean) {
    await this.require(userId, orgId, 'members.view');
    const { rows } = await this.pool.query<{
      id: string;
      role: OrgRole;
      location_id: string | null;
      given_name: string;
      family_name: string;
      granted_at: Date;
      revoked_at: Date | null;
      is_me: boolean;
    }>(
      `SELECT m.id, m.role, m.location_id, pp.given_name, pp.family_name, m.granted_at, m.revoked_at,
              m.user_id = $2 AS is_me
         FROM app.organization_memberships m
         JOIN app.person_profiles pp ON pp.user_id = m.user_id
        WHERE m.organization_id = $1 AND ($3 OR m.revoked_at IS NULL)
        ORDER BY m.granted_at, m.id`,
      [orgId, userId, includeRevoked],
    );
    return {
      members: rows.map((r) => ({
        membership_id: r.id,
        display_name: displayName(r.given_name, r.family_name),
        role: r.role,
        location_id: r.location_id,
        granted_at: r.granted_at.toISOString(),
        revoked_at: r.revoked_at?.toISOString() ?? null,
        is_me: r.is_me,
      })),
    };
  }

  /**
   * Adds a person, identified by their own verified AURELIUS account number, with a role. A role
   * change is a revocation followed by a new grant, so the history of who could do what stays.
   */
  async grant(
    userId: string,
    orgId: string,
    input: { accountNumber: string; role: OrgRole; locationId?: string | undefined },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const actor = await this.require(userId, orgId, 'members.manage', db);
      this.requireActive(actor);
      if (!canManageRole(actor.role, input.role)) {
        throw new ApiError('PERMISSION_DENIED', 'Permission denied');
      }
      if ((input.role === 'CASHIER') !== Boolean(input.locationId)) {
        throw new ApiError('VALIDATION_FAILED', 'A cashier belongs to exactly one location', {
          fields: ['location_id'],
        });
      }
      if (input.locationId) {
        const loc = await db.query(
          `SELECT 1 FROM app.merchant_locations WHERE id = $1 AND organization_id = $2 AND status = 'ACTIVE'`,
          [input.locationId, orgId],
        );
        if (!loc.rowCount) {
          await this.refused(userId, 'merchant_location', input.locationId, orgId);
          throw new ApiError('NOT_FOUND', 'Not found');
        }
      }
      const person = await db.query<{ user_id: string }>(
        `SELECT pa.user_id FROM app.payment_accounts pa JOIN app.users u ON u.id = pa.user_id
          WHERE pa.account_number = $1 AND pa.status = 'ACTIVE' AND u.status = 'ACTIVE'`,
        [input.accountNumber],
      );
      // Same answer for an unknown number and a business or inactive account.
      const memberId = person.rows[0]?.user_id;
      if (!memberId)
        throw new ApiError('BENEFICIARY_UNAVAILABLE', 'No verified person has this number');

      const inserted = await db
        .query<{ id: string }>(
          `INSERT INTO app.organization_memberships (organization_id, user_id, role, location_id, granted_by_user_id)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [orgId, memberId, input.role, input.locationId ?? null, userId],
        )
        .catch((err: unknown) => {
          if (isUniqueViolation(err, 'organization_memberships_active_idx')) {
            throw new ApiError(
              'CONFLICT',
              'This person is already a member; revoke first to change the role',
            );
          }
          throw err;
        });
      const id = inserted.rows[0]!.id;
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'MEMBERSHIP_GRANTED',
          objectType: 'organization_membership',
          objectId: id,
          correlationId,
          details: { organization_id: orgId, role: input.role },
        },
        db,
      );
      return { membership_id: id, role: input.role, location_id: input.locationId ?? null };
    });
  }

  /** Leaving revokes access at once; the membership row and the audit trail stay. */
  async revoke(
    userId: string,
    orgId: string,
    membershipId: string,
    reason: string,
    correlationId: string | null,
  ): Promise<void> {
    await inTransaction(this.pool, async (db) => {
      // Serializes membership changes of one organization: two owners revoking each other at the
      // same time cannot both succeed and leave it without an owner.
      await db.query('SELECT 1 FROM app.organizations WHERE id = $1 FOR UPDATE', [orgId]);
      const actor = await this.require(userId, orgId, 'members.manage', db);
      const { rows } = await db.query<{ role: OrgRole }>(
        `SELECT role FROM app.organization_memberships
          WHERE id = $1 AND organization_id = $2 AND revoked_at IS NULL FOR UPDATE`,
        [membershipId, orgId],
      );
      const target = rows[0];
      if (!target) throw new ApiError('NOT_FOUND', 'Not found');
      if (!canManageRole(actor.role, target.role)) {
        throw new ApiError('PERMISSION_DENIED', 'Permission denied');
      }
      await db.query(
        `UPDATE app.organization_memberships
            SET revoked_at = now(), revoked_by_user_id = $2, revoke_reason = $3
          WHERE id = $1`,
        [membershipId, userId, reason],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'MEMBERSHIP_REVOKED',
          objectType: 'organization_membership',
          objectId: membershipId,
          correlationId,
          details: { organization_id: orgId, role: target.role },
        },
        db,
      );
      // The last-owner rule is a deferred constraint: check it now to answer with a clean error.
      await db
        .query('SET CONSTRAINTS app.organization_memberships_keep_owner IMMEDIATE')
        .catch((err: unknown) => {
          if ((err as { code?: string }).code === 'AP011') {
            throw new ApiError('CONFLICT', 'An organization keeps at least one owner');
          }
          throw err;
        });
    });
  }

  private async view(db: Queryable, orgId: string, role: OrgRole) {
    const { rows } = await db.query<OrgRow>(`${ORG_SELECT} WHERE o.id = $1`, [orgId]);
    return { ...orgView(rows[0]!, can(role, 'org.balance')), my_role: role };
  }
}

function orgView(r: OrgRow, showAccount: boolean) {
  return {
    organization_id: r.id,
    legal_name: r.legal_name,
    trade_name: r.trade_name,
    registration_number: r.registration_number,
    country: r.country,
    address: r.address,
    status: r.status,
    kyb_status: r.kyb_status,
    /** The business verification was done by the SIMULATED connector (no real KYB provider). */
    kyb_simulation: r.kyb_simulation,
    // A cashier does not need the business account; its number is shown to who can see the balance.
    account:
      showAccount && r.account_id
        ? {
            account_id: r.account_id,
            account_number: r.account_number,
            account_number_display: r.account_number ? formatAccountNumber(r.account_number) : null,
            currency: r.currency,
          }
        : null,
    activated_at: r.activated_at?.toISOString() ?? null,
    created_at: r.created_at.toISOString(),
  };
}

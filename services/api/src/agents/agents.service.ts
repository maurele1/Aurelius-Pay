import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type pg from 'pg';
import { SIMULATED_LEGAL_ENTITY } from '../accounts/accounts.policy.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import type { AppConfig } from '../config.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { type Membership, OrganizationsService } from '../organizations/organizations.service.js';
import { can, type OrgPermission } from '../organizations/roles.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { AgentLicenceConnector } from './licence.connector.js';

export interface AgentProfile {
  organization_id: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
  licence_simulation: boolean;
  licence_reference: string;
  float_ledger_account_id: string;
  activated_at: Date;
}

export interface AgentPointRow {
  location_id: string;
  organization_id: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
  opening_hours: string | null;
  name: string;
  address: string;
  city: string;
  location_status: string;
  agent_name: string;
  agent_status: string;
  org_status: string;
  licence_simulation: boolean;
  updated_at: Date;
}

const POINT_SELECT = `
  SELECT pt.location_id, pt.organization_id, pt.status, pt.opening_hours, pt.updated_at,
         l.name, l.address, l.city, l.status AS location_status,
         coalesce(o.trade_name, o.legal_name) AS agent_name, o.status AS org_status,
         p.status AS agent_status, p.licence_simulation
    FROM app.agent_points pt
    JOIN app.merchant_locations l ON l.id = pt.location_id
    JOIN app.organizations o ON o.id = pt.organization_id
    JOIN app.agent_profiles p ON p.organization_id = pt.organization_id`;

/** A point a customer may go to: the point, its location, its agent and its organization active. */
const SERVING = `pt.status = 'ACTIVE' AND l.status = 'ACTIVE' AND p.status = 'ACTIVE' AND o.status = 'ACTIVE'`;

/**
 * Agents (spec ch. 4, 11; ADR-0008). An agent is a verified organization holding a SIMULATED agent
 * licence and an electronic float; its points are its locations offering CASH. Members keep their
 * business roles: owner, manager (supervisor) and cashier (operator of one point).
 */
@Injectable()
export class AgentsService implements OnModuleInit {
  private readonly logger = new Logger('Agents');

  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly orgs: OrganizationsService,
    private readonly ledger: LedgerService,
    private readonly licences: AgentLicenceConnector,
    private readonly audit: AuditService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.config.appEnv !== 'production') {
      this.logger.warn('SIMULATION: fictional agent commissions are allowed in this environment');
      return;
    }
    const { rows } = await this.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM app.agent_commission_rules WHERE placeholder
          AND approved_by IS NOT NULL AND (effective_to IS NULL OR effective_to > now())`,
    );
    if (Number(rows[0]!.n) > 0) {
      throw new Error('Placeholder agent commissions are active: refusing to start in production');
    }
  }

  /** POST /organizations/{id}/agent-profile: the owner asks for the (SIMULATED) agent licence. */
  async activate(userId: string, orgId: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      await db.query('SELECT 1 FROM app.organizations WHERE id = $1 FOR UPDATE', [orgId]);
      const m = await this.orgs.require(userId, orgId, 'agent.manage', db);
      this.orgs.requireActive(m);
      const existing = await this.profile(db, orgId);
      if (existing) throw new ApiError('CONFLICT', 'This organization is already an agent');
      const org = await db.query<{ legal_name: string; country: string; currency: string }>(
        `SELECT o.legal_name, o.country, pa.currency FROM app.organizations o
           JOIN app.payment_accounts pa ON pa.organization_id = o.id WHERE o.id = $1`,
        [orgId],
      );
      const o = org.rows[0]!;
      const licence = await this.licences.check({
        organizationId: orgId,
        legalName: o.legal_name,
        country: o.country,
      });
      if (licence.status !== 'GRANTED') {
        throw new ApiError('IDENTITY_REQUIRED', 'The agent licence was refused');
      }
      const floatId = await this.ledger.openAccount(
        {
          legalEntity: SIMULATED_LEGAL_ENTITY,
          currency: o.currency,
          family: 'AGENT_LIABILITY',
          code: `AGENT_FLOAT:${orgId}`,
          ownerRef: orgId,
        },
        db,
      );
      await db.query(
        `INSERT INTO app.agent_profiles (organization_id, status, licence_simulation,
           licence_reference, float_ledger_account_id, activated_by_user_id)
         VALUES ($1, 'ACTIVE', $2, $3, $4, $5)`,
        [orgId, licence.simulation, licence.reference, floatId, userId],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'AGENT_ACTIVATED',
          objectType: 'organization',
          objectId: orgId,
          correlationId,
          details: { simulation: licence.simulation },
        },
        db,
      );
      return this.profileView(db, (await this.profile(db, orgId))!, m);
    });
  }

  async get(userId: string, orgId: string) {
    const m = await this.orgs.require(userId, orgId, 'org.view');
    const p = await this.profile(this.pool, orgId);
    if (!p) throw new ApiError('NOT_FOUND', 'Not found');
    return this.profileView(this.pool, p, m);
  }

  /** GET /agent-points: points serving now, by city; for customers looking for an agent. */
  async listPoints(filter: { city?: string | undefined; limit: number }) {
    const { rows } = await this.pool.query<AgentPointRow>(
      `${POINT_SELECT}
        WHERE ${SERVING} AND ($1::text IS NULL OR lower(l.city) = lower($1))
        ORDER BY l.city, l.name, pt.location_id LIMIT $2`,
      [filter.city ?? null, filter.limit],
    );
    return { agent_points: rows.map(pointView) };
  }

  /** GET /agent-points/{id}: also tells when a point is not serving (spec ch. 11). */
  async getPoint(pointId: string) {
    const { rows } = await this.pool.query<AgentPointRow>(
      `${POINT_SELECT} WHERE pt.location_id = $1`,
      [pointId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return pointView(rows[0]);
  }

  // ------------------------------------------------------------------------------------------
  // Shared checks for tills, deposits and liquidity
  // ------------------------------------------------------------------------------------------

  async profile(db: Queryable, orgId: string, lock = false): Promise<AgentProfile | undefined> {
    const { rows } = await db.query<AgentProfile>(
      `SELECT * FROM app.agent_profiles WHERE organization_id = $1${lock ? ' FOR SHARE' : ''}`,
      [orgId],
    );
    return rows[0];
  }

  /** The member's rights at an agent; a non-agent organization looks missing. */
  async requireMember(
    userId: string,
    orgId: string,
    permission: OrgPermission,
    db: Queryable = this.pool,
  ): Promise<{ m: Membership; profile: AgentProfile }> {
    const m = await this.orgs.require(userId, orgId, permission, db);
    const profile = await this.profile(db, orgId);
    if (!profile) throw new ApiError('NOT_FOUND', 'Not found');
    return { m, profile };
  }

  /** An agent serving now; otherwise AGENT_UNAVAILABLE before any financial step (ch. 18). */
  requireServing(m: Membership, profile: AgentProfile, point?: { status: string }): void {
    if (m.orgStatus !== 'ACTIVE' || profile.status !== 'ACTIVE') {
      throw new ApiError('AGENT_UNAVAILABLE', 'This agent cannot serve operations now');
    }
    if (point && point.status !== 'ACTIVE') {
      throw new ApiError('AGENT_UNAVAILABLE', 'This agent point cannot serve operations now');
    }
  }

  /** The point a member may act at: a cashier only its own. */
  async point(db: Queryable, m: Membership, pointId: string, lock = false) {
    const scope = can(m.role, 'locations.view_all') ? null : m.locationId;
    if (scope && scope !== pointId) throw new ApiError('NOT_FOUND', 'Not found');
    const { rows } = await db.query<{ status: string; location_status: string }>(
      `SELECT pt.status, l.status AS location_status
         FROM app.agent_points pt JOIN app.merchant_locations l ON l.id = pt.location_id
        WHERE pt.location_id = $1 AND pt.organization_id = $2${lock ? ' FOR UPDATE OF pt' : ''}`,
      [pointId, m.organizationId],
    );
    const r = rows[0];
    if (!r) throw new ApiError('NOT_FOUND', 'Not found');
    return { status: r.location_status === 'ACTIVE' ? r.status : 'CLOSED' };
  }

  private async profileView(db: Queryable, p: AgentProfile, m: Membership) {
    // The float is shown to who can see the balance: never to an operator.
    let float = null;
    if (can(m.role, 'org.balance')) {
      const b = await this.ledger.getBalance(p.float_ledger_account_id, db);
      float = {
        currency: b.currency,
        posted_minor: b.postedMinor.toString(),
        available_minor: b.availableMinor.toString(),
      };
    }
    return {
      organization_id: p.organization_id,
      status: p.status,
      licence_reference: p.licence_reference,
      /** The licence was granted by the SIMULATED connector (no regulated partner yet). */
      licence_simulation: p.licence_simulation,
      float,
      activated_at: p.activated_at.toISOString(),
      my_role: m.role,
    };
  }
}

function pointView(r: AgentPointRow) {
  const serving =
    r.status === 'ACTIVE' &&
    r.location_status === 'ACTIVE' &&
    r.agent_status === 'ACTIVE' &&
    r.org_status === 'ACTIVE';
  return {
    agent_point_id: r.location_id,
    organization_id: r.organization_id,
    agent_name: r.agent_name,
    name: r.name,
    address: r.address,
    city: r.city,
    opening_hours: r.opening_hours,
    status: serving
      ? 'ACTIVE'
      : r.status === 'CLOSED' || r.location_status !== 'ACTIVE'
        ? 'CLOSED'
        : 'SUSPENDED',
    services: serving ? ['CASH_DEPOSIT', 'CASH_WITHDRAWAL'] : [],
    updated_at: r.updated_at.toISOString(),
    simulation: r.licence_simulation,
  };
}

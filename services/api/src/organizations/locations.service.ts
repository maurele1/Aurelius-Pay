import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../common/audit.service.js';
import { inTransaction, isUniqueViolation } from '../common/db.js';
import { locationQrUri } from '../invoices/payment-links.js';
import { PG_POOL } from '../tokens.js';
import { type Membership, OrganizationsService } from './organizations.service.js';
import { can } from './roles.js';

export type LocationService = 'SALES' | 'INVOICES' | 'CASH';

interface LocationRow {
  id: string;
  name: string;
  address: string;
  city: string;
  services: LocationService[];
  status: string;
  created_at: Date;
  closed_at: Date | null;
}

interface TillRow {
  id: string;
  location_id: string;
  label: string;
  status: string;
  created_at: Date;
  closed_at: Date | null;
}

/**
 * Merchant locations and tills (spec ch. 8, 17 MerchantLocation). A cashier only ever sees the
 * location it belongs to; another organization's location is reported as missing.
 */
@Injectable()
export class LocationsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly orgs: OrganizationsService,
    private readonly audit: AuditService,
  ) {}

  async list(userId: string, orgId: string) {
    const m = await this.orgs.require(userId, orgId, 'org.view');
    const { rows } = await this.pool.query<LocationRow>(
      `SELECT * FROM app.merchant_locations
        WHERE organization_id = $1 AND ($2::uuid IS NULL OR id = $2)
        ORDER BY created_at, id`,
      [orgId, scopeOf(m)],
    );
    return { locations: rows.map(locationView) };
  }

  async create(
    userId: string,
    orgId: string,
    input: {
      name: string;
      address: string;
      city: string;
      services: LocationService[];
      opening_hours?: string | undefined;
    },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const m = await this.orgs.require(userId, orgId, 'locations.manage', db);
      this.orgs.requireActive(m);
      const cash = input.services.includes('CASH');
      if (cash) {
        // Cash services need an active agent licence (ADR-0008).
        const agent = await db.query<{ status: string }>(
          'SELECT status FROM app.agent_profiles WHERE organization_id = $1 FOR SHARE',
          [orgId],
        );
        if (agent.rows[0]?.status !== 'ACTIVE') {
          throw new ApiError('ACCOUNT_RESTRICTED', 'Cash services need an active agent licence');
        }
      } else if (input.opening_hours) {
        throw new ApiError('VALIDATION_FAILED', 'Opening hours are for agent points', {
          fields: ['opening_hours'],
        });
      }
      const { rows } = await db.query<LocationRow>(
        `INSERT INTO app.merchant_locations (organization_id, name, address, city, services, created_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [orgId, input.name, input.address, input.city, [...new Set(input.services)], userId],
      );
      const loc = rows[0]!;
      if (cash) {
        await db.query(
          `INSERT INTO app.agent_points (location_id, organization_id, opening_hours)
           VALUES ($1, $2, $3)`,
          [loc.id, orgId, input.opening_hours ?? null],
        );
      }
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'LOCATION_CREATED',
          objectType: 'merchant_location',
          objectId: loc.id,
          correlationId,
          details: { organization_id: orgId },
        },
        db,
      );
      return locationView(loc);
    });
  }

  async listTills(userId: string, orgId: string, locationId: string) {
    const m = await this.orgs.require(userId, orgId, 'org.view');
    await this.visibleLocation(m, locationId);
    const { rows } = await this.pool.query<TillRow>(
      `SELECT * FROM app.merchant_tills WHERE location_id = $1 AND organization_id = $2
        ORDER BY created_at, id`,
      [locationId, orgId],
    );
    return { tills: rows.map(tillView) };
  }

  async createTill(
    userId: string,
    orgId: string,
    locationId: string,
    label: string,
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const m = await this.orgs.require(userId, orgId, 'locations.manage', db);
      this.orgs.requireActive(m);
      const loc = await db.query<{ status: string }>(
        `SELECT status FROM app.merchant_locations WHERE id = $1 AND organization_id = $2 FOR SHARE`,
        [locationId, orgId],
      );
      if (!loc.rows[0]) {
        await this.orgs.refused(userId, 'merchant_location', locationId, orgId);
        throw new ApiError('NOT_FOUND', 'Not found');
      }
      if (loc.rows[0].status !== 'ACTIVE') {
        throw new ApiError('CONFLICT', 'This location is closed');
      }
      const { rows } = await db
        .query<TillRow>(
          `INSERT INTO app.merchant_tills (organization_id, location_id, label, created_by_user_id)
           VALUES ($1, $2, $3, $4) RETURNING *`,
          [orgId, locationId, label, userId],
        )
        .catch((err: unknown) => {
          if (isUniqueViolation(err, 'merchant_tills_location_id_label_key')) {
            throw new ApiError('CONFLICT', 'A till with this label already exists here');
          }
          throw err;
        });
      const till = rows[0]!;
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'TILL_CREATED',
          objectType: 'merchant_till',
          objectId: till.id,
          correlationId,
          details: { organization_id: orgId, location_id: locationId },
        },
        db,
      );
      return tillView(till);
    });
  }

  private async visibleLocation(m: Membership, locationId: string): Promise<void> {
    const scope = scopeOf(m);
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM app.merchant_locations WHERE id = $1 AND organization_id = $2',
      [locationId, m.organizationId],
    );
    if (!rowCount || (scope && scope !== locationId)) {
      await this.orgs.refused(m.userId, 'merchant_location', locationId, m.organizationId);
      throw new ApiError('NOT_FOUND', 'Not found');
    }
  }
}

/** The one location a cashier may see, or null for roles that see them all. */
function scopeOf(m: Membership): string | null {
  return can(m.role, 'locations.view_all') ? null : m.locationId;
}

function locationView(r: LocationRow) {
  return {
    location_id: r.id,
    name: r.name,
    address: r.address,
    city: r.city,
    services: r.services,
    status: r.status,
    created_at: r.created_at.toISOString(),
    closed_at: r.closed_at?.toISOString() ?? null,
    // Static QR (spec ch. 8): names the payee only; it never authorizes a debit.
    qr_uri: r.status === 'ACTIVE' && r.services.includes('SALES') ? locationQrUri(r.id) : null,
  };
}

function tillView(r: TillRow) {
  return {
    till_id: r.id,
    location_id: r.location_id,
    label: r.label,
    status: r.status,
    created_at: r.created_at.toISOString(),
    closed_at: r.closed_at?.toISOString() ?? null,
  };
}

import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import type { Queryable } from '../common/audit.service.js';
import type { AppConfig } from '../config.js';
import {
  FUNDING_CONNECTORS,
  FUNDING_METHODS,
  type FundingMethod,
} from '../funding/funding.connector.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import type { StaffRole } from './staff.js';

/** What a FUNDING_METHOD_CHANGE request sets: the whole row (ADR-0028). */
export interface FundingMethodSettings {
  country: string;
  method: FundingMethod;
  connector: string;
  provider_name: string | null;
  enabled: boolean;
}

const READERS: readonly StaffRole[] = ['COMPLIANCE', 'FINANCE', 'AUDITOR'];

/**
 * Funding methods per country in the operations portal (ADR-0028): COMPLIANCE prepares a change,
 * FINANCE approves it, and the database refuses any row that is not exactly the approved request.
 */
@Injectable()
export class FundingMethodsAdminService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async list(userId: string) {
    const roles = await this.roles(userId);
    if (!roles.some((r) => READERS.includes(r))) {
      throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    }
    const { rows } = await this.pool.query<
      FundingMethodSettings & { updated_at: Date; pending: string | null }
    >(
      `SELECT f.country, f.method, f.connector, f.provider_name, f.enabled, f.updated_at,
              (SELECT r.id FROM app.ops_requests r
                WHERE r.kind = 'FUNDING_METHOD_CHANGE' AND r.status = 'PENDING'
                  AND r.payload ->> 'country' = f.country AND r.payload ->> 'method' = f.method
                  AND r.expires_at > now()) AS pending
         FROM app.funding_methods f ORDER BY f.country, f.method`,
    );
    return {
      funding_methods: rows.map((r) => ({
        ...pick(r),
        simulation: r.connector === 'SIMULATED',
        updated_at: r.updated_at.toISOString(),
        pending_request_id: r.pending,
      })),
      methods: [...FUNDING_METHODS],
      connectors: [...FUNDING_CONNECTORS],
      can_prepare: roles.includes('COMPLIANCE'),
      simulation: true,
    };
  }

  /** Checks a FUNDING_METHOD_CHANGE before it is prepared; the payload is the whole row to write. */
  async prepare(db: Queryable, input: FundingMethodSettings) {
    const invalid = (field: string, reason: string) =>
      new ApiError('VALIDATION_FAILED', 'Invalid funding method', { fields: [field], reason });
    const { rows } = await db.query<{ known: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM app.countries WHERE code = $1) AS known',
      [input.country],
    );
    if (!rows[0]!.known) throw invalid('country', 'COUNTRY_UNKNOWN');
    if (!(FUNDING_CONNECTORS as readonly string[]).includes(input.connector)) {
      throw invalid('connector', 'FUNDING_CONNECTOR_UNKNOWN');
    }
    if (this.config.appEnv === 'production' && input.enabled && input.connector === 'SIMULATED') {
      throw invalid('connector', 'SIMULATED_CONNECTOR_IN_PRODUCTION');
    }
    return { payload: { ...pick(input) } };
  }

  /** The effect of an approved FUNDING_METHOD_CHANGE request, in the approval's transaction. */
  async apply(db: Queryable, r: { id: string; payload: Record<string, unknown> }) {
    const s = pick(r.payload as unknown as FundingMethodSettings);
    await db.query(
      `INSERT INTO app.funding_methods (country, method, connector, provider_name, enabled,
         change_request_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (country, method) DO UPDATE SET
         connector = EXCLUDED.connector, provider_name = EXCLUDED.provider_name,
         enabled = EXCLUDED.enabled, change_request_id = EXCLUDED.change_request_id`,
      [s.country, s.method, s.connector, s.provider_name, s.enabled, r.id],
    );
    return { funding_method: s };
  }

  private async roles(userId: string): Promise<StaffRole[]> {
    const { rows } = await this.pool.query<{ role: StaffRole }>(
      `SELECT g.role FROM app.staff_role_grants g
         JOIN app.staff_members m ON m.user_id = g.staff_user_id
        WHERE g.staff_user_id = $1 AND g.revoked_at IS NULL AND m.status = 'ACTIVE'`,
      [userId],
    );
    return rows.map((r) => r.role);
  }
}

function pick(s: FundingMethodSettings): FundingMethodSettings {
  return {
    country: s.country,
    method: s.method,
    connector: s.connector,
    provider_name: s.provider_name ?? null,
    enabled: s.enabled,
  };
}

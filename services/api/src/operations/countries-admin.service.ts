import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import type { Queryable } from '../common/audit.service.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import type { StaffRole } from './staff.js';

/**
 * Bank connectors built in the code. Choosing a partner bank in the portal picks one of these; a
 * real bank needs its own connector first (ADR-0027). SIMULATED is refused for an open country in
 * production.
 */
export const BANK_CONNECTORS = ['SIMULATED'] as const;

/** What a COUNTRY_CHANGE request sets: every key, null when not recorded (ADR-0027). */
export interface CountrySettings {
  code: string;
  currency: string;
  time_zone: string;
  opening_enabled: boolean;
  partner_bank: string;
  partner_bank_name: string | null;
  link_domain: string | null;
  hosting_provider: string | null;
  hosting_region: string | null;
}

const KEYS: readonly (keyof CountrySettings)[] = [
  'code',
  'currency',
  'time_zone',
  'opening_enabled',
  'partner_bank',
  'partner_bank_name',
  'link_domain',
  'hosting_provider',
  'hosting_region',
];
const READERS: readonly StaffRole[] = ['COMPLIANCE', 'FINANCE', 'AUDITOR'];

/**
 * Countries in the operations portal (ADR-0027): COMPLIANCE prepares a change, FINANCE approves it,
 * and the database refuses any row that is not exactly the approved request.
 */
@Injectable()
export class CountriesAdminService {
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
      CountrySettings & { updated_at: Date; pending: string | null }
    >(
      `SELECT c.code, c.currency, c.time_zone, c.opening_enabled, c.partner_bank, c.partner_bank_name,
              c.link_domain, c.hosting_provider, c.hosting_region, c.updated_at,
              (SELECT r.id FROM app.ops_requests r
                WHERE r.kind = 'COUNTRY_CHANGE' AND r.status = 'PENDING'
                  AND r.payload ->> 'code' = c.code AND r.expires_at > now()) AS pending
         FROM app.countries c ORDER BY c.code`,
    );
    const currencies = await this.pool.query<{ code: string }>(
      'SELECT code FROM ledger.currencies ORDER BY code',
    );
    return {
      countries: rows.map((r) => ({
        ...pick(r),
        updated_at: r.updated_at.toISOString(),
        pending_request_id: r.pending,
      })),
      currencies: currencies.rows.map((c) => c.code),
      bank_connectors: [...BANK_CONNECTORS],
      can_prepare: roles.includes('COMPLIANCE'),
      simulation: true,
    };
  }

  /** Checks a COUNTRY_CHANGE before it is prepared; the payload is the whole row to write. */
  async prepare(db: Queryable, input: CountrySettings) {
    const invalid = (field: string, reason: string) =>
      new ApiError('VALIDATION_FAILED', 'Invalid country', { fields: [field], reason });
    const { rows } = await db.query<{
      currency_known: boolean;
      time_zone_known: boolean;
      current_currency: string | null;
    }>(
      `SELECT EXISTS (SELECT 1 FROM ledger.currencies WHERE code = $1) AS currency_known,
              EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = $2) AS time_zone_known,
              (SELECT currency FROM app.countries WHERE code = $3 FOR UPDATE) AS current_currency`,
      [input.currency, input.time_zone, input.code],
    );
    const r = rows[0]!;
    if (!r.currency_known) throw invalid('currency', 'CURRENCY_UNKNOWN');
    if (!r.time_zone_known) throw invalid('time_zone', 'TIME_ZONE_UNKNOWN');
    if (r.current_currency !== null && r.current_currency !== input.currency) {
      throw invalid('currency', 'CURRENCY_IMMUTABLE');
    }
    if (!(BANK_CONNECTORS as readonly string[]).includes(input.partner_bank)) {
      throw invalid('partner_bank', 'BANK_CONNECTOR_UNKNOWN');
    }
    if (
      this.config.appEnv === 'production' &&
      input.opening_enabled &&
      input.partner_bank === 'SIMULATED'
    ) {
      throw invalid('partner_bank', 'SIMULATED_BANK_IN_PRODUCTION');
    }
    return { payload: { ...pick(input), existing: r.current_currency !== null } };
  }

  /** The effect of an approved COUNTRY_CHANGE request, in the approval's transaction. */
  async apply(db: Queryable, r: { id: string; payload: Record<string, unknown> }) {
    const s = pick(r.payload as unknown as CountrySettings);
    const values = [...KEYS.map((k) => s[k]), r.id];
    await db.query(
      `INSERT INTO app.countries (code, currency, time_zone, opening_enabled, partner_bank,
         partner_bank_name, link_domain, hosting_provider, hosting_region, change_request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (code) DO UPDATE SET
         time_zone = EXCLUDED.time_zone, opening_enabled = EXCLUDED.opening_enabled,
         partner_bank = EXCLUDED.partner_bank, partner_bank_name = EXCLUDED.partner_bank_name,
         link_domain = EXCLUDED.link_domain, hosting_provider = EXCLUDED.hosting_provider,
         hosting_region = EXCLUDED.hosting_region, change_request_id = EXCLUDED.change_request_id`,
      values,
    );
    return { country: s };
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

function pick(s: CountrySettings): CountrySettings {
  return {
    code: s.code,
    currency: s.currency,
    time_zone: s.time_zone,
    opening_enabled: s.opening_enabled,
    partner_bank: s.partner_bank,
    partner_bank_name: s.partner_bank_name ?? null,
    link_domain: s.link_domain ?? null,
    hosting_provider: s.hosting_provider ?? null,
    hosting_region: s.hosting_region ?? null,
  };
}

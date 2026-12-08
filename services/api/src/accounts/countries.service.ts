import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import type { Queryable } from '../common/audit.service.js';
import { PG_POOL } from '../tokens.js';

export interface Country {
  code: string;
  currency: string;
  currencyDecimals: number;
  timeZone: string;
  openingEnabled: boolean;
}

/**
 * Countries are configuration (ADR-0026, migration 0025): the table app.countries says where an
 * account or an organization can be opened, in which currency, and the time zone of its business
 * day. Nothing in the code names a country. Changed only by a reviewed migration.
 */
@Injectable()
export class CountriesService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async list(db: Queryable = this.pool): Promise<Country[]> {
    const { rows } = await db.query<{
      code: string;
      currency: string;
      minor_unit: number;
      time_zone: string;
      opening_enabled: boolean;
    }>(
      `SELECT c.code, c.currency, cur.minor_unit, c.time_zone, c.opening_enabled
         FROM app.countries c JOIN ledger.currencies cur ON cur.code = c.currency
        ORDER BY c.code`,
    );
    return rows.map((r) => ({
      code: r.code,
      currency: r.currency,
      currencyDecimals: r.minor_unit,
      timeZone: r.time_zone,
      openingEnabled: r.opening_enabled,
    }));
  }

  /** The country where an account may be opened now, or null (unknown or not open). */
  async opening(code: string, db: Queryable = this.pool): Promise<Country | null> {
    const c = (await this.list(db)).find((x) => x.code === code);
    return c?.openingEnabled ? c : null;
  }

  async get(code: string, db: Queryable = this.pool): Promise<Country | null> {
    return (await this.list(db)).find((x) => x.code === code) ?? null;
  }
}

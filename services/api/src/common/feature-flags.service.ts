import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { PG_POOL } from '../tokens.js';
import { ApiError } from './api-error.js';
import type { Queryable } from './audit.service.js';

/** Server flags of the AP card (migration 0018, ADR-0018). Hiding a button is not enough. */
export const FEATURE_FLAGS = [
  'quick_pay_enabled',
  'payment_requests_enabled',
  'qr_receive_enabled',
  'proximity_sessions_enabled',
  'proximity_ble_enabled',
  'nfc_enabled',
] as const;
export type FeatureFlag = (typeof FEATURE_FLAGS)[number];

/**
 * Read on every use (one indexed row), so a change by the schema owner applies at once on every
 * API instance. A flag missing from the table counts as off.
 */
@Injectable()
export class FeatureFlagsService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async all(db: Queryable = this.pool): Promise<Record<FeatureFlag, boolean>> {
    const { rows } = await db.query<{ key: string; enabled: boolean }>(
      'SELECT key, enabled FROM app.feature_flags',
    );
    const on = new Set(rows.filter((r) => r.enabled).map((r) => r.key));
    return Object.fromEntries(FEATURE_FLAGS.map((f) => [f, on.has(f)])) as Record<
      FeatureFlag,
      boolean
    >;
  }

  async isEnabled(flag: FeatureFlag, db: Queryable = this.pool): Promise<boolean> {
    const { rows } = await db.query<{ enabled: boolean }>(
      'SELECT enabled FROM app.feature_flags WHERE key = $1',
      [flag],
    );
    return rows[0]?.enabled === true;
  }

  /** PERMISSION_DENIED with reason FEATURE_DISABLED: no new error code outside spec ch. 18. */
  async require(flag: FeatureFlag, db: Queryable = this.pool): Promise<void> {
    if (!(await this.isEnabled(flag, db))) {
      throw new ApiError('PERMISSION_DENIED', 'This feature is not available', {
        reason: 'FEATURE_DISABLED',
        feature: flag,
      });
    }
  }
}

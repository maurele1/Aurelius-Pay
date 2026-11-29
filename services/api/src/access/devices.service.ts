import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { PG_POOL } from '../tokens.js';
import type { SessionPrincipal } from './access.decorators.js';
import { SessionService } from './session.service.js';

/** The holder's passkeys and their sessions (spec ch. 6 "Sessions et appareils"). */
@Injectable()
export class DevicesService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
  ) {}

  async list(principal: SessionPrincipal) {
    const { rows } = await this.pool.query<{
      id: string;
      device_name: string | null;
      created_at: Date;
      last_used_at: Date | null;
      active_sessions: string;
    }>(
      `SELECT d.id, d.device_name, d.created_at, d.last_used_at,
              (SELECT count(*) FROM app.sessions s
                WHERE s.credential_id = d.id AND s.revoked_at IS NULL AND s.rotated_at IS NULL
                  AND s.refresh_expires_at > now()) AS active_sessions
         FROM app.device_credentials d
        WHERE d.user_id = $1 AND d.revoked_at IS NULL
        ORDER BY d.created_at`,
      [principal.userId],
    );
    return {
      devices: rows.map((r) => ({
        id: r.id,
        device_name: r.device_name,
        created_at: r.created_at.toISOString(),
        last_used_at: r.last_used_at?.toISOString() ?? null,
        active_sessions: Number(r.active_sessions),
        current: r.id === principal.credentialId,
      })),
    };
  }

  async revoke(principal: SessionPrincipal, deviceId: string, correlationId: string | null) {
    await inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM app.device_credentials WHERE user_id = $1 AND revoked_at IS NULL FOR UPDATE`,
        [principal.userId],
      );
      if (!rows.some((r) => r.id === deviceId)) throw new ApiError('NOT_FOUND', 'Not found');
      if (rows.length === 1) {
        throw new ApiError(
          'CONFLICT',
          'You cannot remove your only passkey; add another one first',
        );
      }
      await db.query(
        `UPDATE app.device_credentials SET revoked_at = now(), revoke_reason = 'REVOKED_BY_HOLDER' WHERE id = $1`,
        [deviceId],
      );
      await this.sessions.revokeForCredential(db, deviceId, 'DEVICE_REVOKED');
      await this.audit.record(
        {
          actorUserId: principal.userId,
          action: 'PASSKEY_REVOKED',
          objectType: 'device_credential',
          objectId: deviceId,
          correlationId,
        },
        db,
      );
    });
  }
}

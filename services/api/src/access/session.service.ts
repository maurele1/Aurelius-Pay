import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { hashToken, newToken, tokenKind } from '../common/tokens.js';
import { PG_POOL } from '../tokens.js';
import type { SessionAudience } from './access.decorators.js';
import { ACCESS_POLICY } from './access.policy.js';

export interface SessionTokens {
  session_id: string;
  access_token: string;
  access_expires_at: string;
  refresh_token: string;
  refresh_expires_at: string;
}

/**
 * Short sessions with refresh-token rotation (spec ch. 6). Reusing an already-rotated refresh token
 * is treated as theft: the whole session family is revoked.
 */
@Injectable()
export class SessionService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly audit: AuditService,
  ) {}

  async create(
    db: Queryable,
    input: {
      userId: string;
      credentialId: string;
      authenticatedAt: Date;
      viaRecovery?: boolean;
      familyId?: string;
      audience?: SessionAudience;
    },
  ): Promise<SessionTokens> {
    const access = newToken('acc');
    const refresh = newToken('ref');
    const now = Date.now();
    const accessExpires = new Date(now + ACCESS_POLICY.accessTokenTtlSeconds * 1000);
    // Operations sessions are short: their refresh token is the idle limit (ADR-0013).
    const refreshTtl =
      input.audience === 'OPERATIONS'
        ? ACCESS_POLICY.operationsIdleSeconds
        : ACCESS_POLICY.refreshTokenTtlSeconds;
    const refreshExpires = new Date(now + refreshTtl * 1000);
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO app.sessions (user_id, credential_id, family_id, access_hash, access_expires_at,
                                 refresh_hash, refresh_expires_at, authenticated_at, via_recovery, audience)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [
        input.userId,
        input.credentialId,
        input.familyId ?? randomUUID(),
        access.hash,
        accessExpires,
        refresh.hash,
        refreshExpires,
        input.authenticatedAt,
        input.viaRecovery ?? false,
        input.audience ?? 'CUSTOMER',
      ],
    );
    return {
      session_id: rows[0]!.id,
      access_token: access.token,
      access_expires_at: accessExpires.toISOString(),
      refresh_token: refresh.token,
      refresh_expires_at: refreshExpires.toISOString(),
    };
  }

  async refresh(refreshToken: string, correlationId: string | null): Promise<SessionTokens> {
    if (tokenKind(refreshToken) !== 'ref') {
      throw new ApiError('AUTHENTICATION_REQUIRED', 'Authentication required');
    }
    const result = await inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<{
        id: string;
        user_id: string;
        credential_id: string;
        family_id: string;
        authenticated_at: Date;
        via_recovery: boolean;
        audience: SessionAudience;
        rotated_at: Date | null;
        revoked_at: Date | null;
        refresh_expires_at: Date;
        usable: boolean;
      }>(
        `SELECT s.*, (u.status = 'ACTIVE' AND d.revoked_at IS NULL AND (u.kind = 'PERSON' OR EXISTS (
                  SELECT 1 FROM app.staff_members m WHERE m.user_id = u.id AND m.status = 'ACTIVE')))
                  AS usable
           FROM app.sessions s
           JOIN app.users u ON u.id = s.user_id
           JOIN app.device_credentials d ON d.id = s.credential_id
          WHERE s.refresh_hash = $1 FOR UPDATE OF s`,
        [hashToken(refreshToken)],
      );
      const s = rows[0];
      if (!s || s.revoked_at) return null;
      if (s.rotated_at) {
        await this.revokeFamily(db, s.family_id, 'REFRESH_TOKEN_REUSE');
        await this.audit.record(
          {
            actorUserId: s.user_id,
            action: 'SESSION_REFRESH_REUSE',
            objectType: 'session_family',
            objectId: s.family_id,
            correlationId,
          },
          db,
        );
        return 'reuse' as const;
      }
      if (s.refresh_expires_at.getTime() <= Date.now() || !s.usable) return null;
      // An operations session ends 8 hours after its passkey login, whatever the activity.
      if (
        s.audience === 'OPERATIONS' &&
        Date.now() - s.authenticated_at.getTime() > ACCESS_POLICY.operationsMaxSessionSeconds * 1000
      ) {
        return null;
      }
      await db.query('UPDATE app.sessions SET rotated_at = now() WHERE id = $1', [s.id]);
      return this.create(db, {
        userId: s.user_id,
        credentialId: s.credential_id,
        authenticatedAt: s.authenticated_at,
        viaRecovery: s.via_recovery,
        familyId: s.family_id,
        audience: s.audience,
      });
    });
    if (!result || result === 'reuse') {
      throw new ApiError('AUTHENTICATION_REQUIRED', 'Authentication required');
    }
    return result;
  }

  async revokeFamily(db: Queryable, familyId: string, reason: string): Promise<void> {
    await db.query(
      `UPDATE app.sessions SET revoked_at = now(), revoke_reason = $2
        WHERE family_id = $1 AND revoked_at IS NULL`,
      [familyId, reason],
    );
  }

  async revokeAllForUser(db: Queryable, userId: string, reason: string): Promise<void> {
    await db.query(
      `UPDATE app.sessions SET revoked_at = now(), revoke_reason = $2
        WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId, reason],
    );
  }

  async revokeForCredential(db: Queryable, credentialId: string, reason: string): Promise<void> {
    await db.query(
      `UPDATE app.sessions SET revoked_at = now(), revoke_reason = $2
        WHERE credential_id = $1 AND revoked_at IS NULL`,
      [credentialId, reason],
    );
  }
}

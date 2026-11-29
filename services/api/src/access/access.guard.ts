import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { hashToken, tokenKind } from '../common/tokens.js';
import { PG_POOL } from '../tokens.js';
import {
  ACCESS_KEY,
  type AccessKind,
  type Principal,
  type RequestWithPrincipal,
} from './access.decorators.js';
import { ACCESS_POLICY } from './access.policy.js';

/**
 * Global guard: authenticates the bearer token server-side on every request and enforces the
 * route's @Access rule. A route without a rule is refused.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const kinds = this.reflector.getAllAndOverride<AccessKind[] | undefined>(ACCESS_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!kinds || kinds.length === 0) {
      throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    }
    const req = ctx.switchToHttp().getRequest<RequestWithPrincipal>();
    if (kinds.includes('public')) {
      req.principal = { kind: 'public' };
      return true;
    }

    const header = req.header('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const kind = tokenKind(token);
    if (!kind) throw new ApiError('AUTHENTICATION_REQUIRED', 'Authentication required');

    const principal = await this.resolve(kind, hashToken(token));
    if (!principal) throw new ApiError('AUTHENTICATION_REQUIRED', 'Authentication required');

    const allowed =
      (principal.kind === 'registration' && kinds.includes('registration')) ||
      (principal.kind === 'recovery' && kinds.includes('recovery')) ||
      (principal.kind === 'session' &&
        (kinds.includes('session') ||
          (kinds.includes('recent-session') &&
            Date.now() - principal.authenticatedAt.getTime() <=
              ACCESS_POLICY.recentAuthSeconds * 1000)));
    if (!allowed) {
      if (principal.kind === 'session' && kinds.includes('recent-session')) {
        throw new ApiError(
          'ADDITIONAL_VERIFICATION_REQUIRED',
          'Sign in again with your passkey to continue',
        );
      }
      throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    }
    req.principal = principal;
    return true;
  }

  private async resolve(kind: string, hash: string): Promise<Principal | undefined> {
    if (kind === 'acc') {
      const { rows } = await this.pool.query<{
        id: string;
        user_id: string;
        family_id: string;
        credential_id: string;
        authenticated_at: Date;
        via_recovery: boolean;
      }>(
        `SELECT s.id, s.user_id, s.family_id, s.credential_id, s.authenticated_at, s.via_recovery
           FROM app.sessions s
           JOIN app.users u ON u.id = s.user_id
           JOIN app.device_credentials d ON d.id = s.credential_id
          WHERE s.access_hash = $1 AND s.access_expires_at > now()
            AND s.revoked_at IS NULL AND s.rotated_at IS NULL
            AND d.revoked_at IS NULL AND u.status = 'ACTIVE'`,
        [hash],
      );
      const r = rows[0];
      return r
        ? {
            kind: 'session',
            userId: r.user_id,
            sessionId: r.id,
            familyId: r.family_id,
            credentialId: r.credential_id,
            authenticatedAt: r.authenticated_at,
            viaRecovery: r.via_recovery,
          }
        : undefined;
    }
    if (kind === 'reg') {
      const { rows } = await this.pool.query<{ id: string; user_id: string }>(
        `SELECT id, user_id FROM app.registrations WHERE token_hash = $1 AND token_expires_at > now()`,
        [hash],
      );
      const r = rows[0];
      return r ? { kind: 'registration', userId: r.user_id, registrationId: r.id } : undefined;
    }
    if (kind === 'rec') {
      const { rows } = await this.pool.query<{ id: string; user_id: string }>(
        `SELECT id, user_id FROM app.recovery_cases
          WHERE token_hash = $1 AND token_expires_at > now() AND status = 'APPROVED'`,
        [hash],
      );
      const r = rows[0];
      return r ? { kind: 'recovery', userId: r.user_id, recoveryCaseId: r.id } : undefined;
    }
    return undefined; // refresh tokens are only accepted by POST /auth/refresh, in its body
  }
}

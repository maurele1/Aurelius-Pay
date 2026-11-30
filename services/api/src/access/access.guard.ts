import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { NO_RATE_LIMIT, RateLimitService } from '../common/rate-limit.service.js';
import { hashToken, tokenKind } from '../common/tokens.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import {
  ACCESS_KEY,
  type AccessKind,
  type Principal,
  type RequestWithPrincipal,
  type SessionAudience,
  type SessionPrincipal,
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
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly rateLimit: RateLimitService,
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
      // Anyone may call it, so each client is counted per endpoint (finding H-2).
      const skip = this.reflector.getAllAndOverride<boolean | undefined>(NO_RATE_LIMIT, [
        ctx.getHandler(),
        ctx.getClass(),
      ]);
      if (!skip) {
        await this.rateLimit.hit(
          `public:${ctx.getClass().name}.${ctx.getHandler().name}:${req.ip ?? 'unknown'}`,
          this.config.publicRateLimitPerMinute,
          60,
        );
      }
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
      (principal.kind === 'device-link' && kinds.includes('device-link')) ||
      (principal.kind === 'session' && sessionAllowed(principal, kinds));
    if (!allowed) {
      if (principal.kind === 'session' && kinds.includes(recentKind(principal.audience))) {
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
        audience: SessionAudience;
      }>(
        `SELECT s.id, s.user_id, s.family_id, s.credential_id, s.authenticated_at, s.via_recovery,
                s.audience
           FROM app.sessions s
           JOIN app.users u ON u.id = s.user_id
           JOIN app.device_credentials d ON d.id = s.credential_id
          WHERE s.access_hash = $1 AND s.access_expires_at > now()
            AND s.revoked_at IS NULL AND s.rotated_at IS NULL
            AND d.revoked_at IS NULL AND u.status = 'ACTIVE'
            AND (u.kind = 'PERSON' OR EXISTS (
                  SELECT 1 FROM app.staff_members m WHERE m.user_id = u.id AND m.status = 'ACTIVE'))`,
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
            audience: r.audience,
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
    if (kind === 'lnk') {
      const { rows } = await this.pool.query<{ id: string; user_id: string }>(
        `SELECT l.id, l.user_id FROM app.device_links l JOIN app.users u ON u.id = l.user_id
          WHERE l.token_hash = $1 AND l.token_expires_at > now() AND l.completed_at IS NULL
            AND l.cancelled_at IS NULL AND u.status = 'ACTIVE'`,
        [hash],
      );
      const r = rows[0];
      return r ? { kind: 'device-link', userId: r.user_id, deviceLinkId: r.id } : undefined;
    }
    return undefined; // refresh tokens are only accepted by POST /auth/refresh, in its body
  }
}

const PLAIN: Record<SessionAudience, AccessKind> = {
  CUSTOMER: 'session',
  BUSINESS: 'business-session',
  AGENT: 'agent-session',
  OPERATIONS: 'operations-session',
};
const RECENT: Record<SessionAudience, AccessKind> = {
  CUSTOMER: 'recent-session',
  BUSINESS: 'recent-business-session',
  AGENT: 'recent-agent-session',
  OPERATIONS: 'recent-operations-session',
};

function recentKind(audience: SessionAudience): AccessKind {
  return RECENT[audience];
}

/** The route must name this session's audience; "recent" also needs a recent passkey check. */
function sessionAllowed(p: SessionPrincipal, kinds: AccessKind[]): boolean {
  if (kinds.includes(PLAIN[p.audience])) return true;
  return (
    kinds.includes(recentKind(p.audience)) &&
    Date.now() - p.authenticatedAt.getTime() <= ACCESS_POLICY.recentAuthSeconds * 1000
  );
}

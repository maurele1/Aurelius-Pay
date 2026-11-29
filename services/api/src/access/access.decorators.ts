import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';

/**
 * Who may call a route. Routes without @Access are refused (deny by default).
 * - public: anyone
 * - registration: holder of a signup token (only to register the first passkey)
 * - recovery: holder of an approved recovery case token (only to register a replacement passkey)
 * - session: a signed-in user
 * - recent-session: a signed-in user whose passkey check is recent (sensitive actions)
 */
export type AccessKind = 'public' | 'registration' | 'recovery' | 'session' | 'recent-session';

export const ACCESS_KEY = 'aurelius:access';
export const Access = (...kinds: AccessKind[]) => SetMetadata(ACCESS_KEY, kinds);

export type Principal =
  | {
      kind: 'session';
      userId: string;
      sessionId: string;
      familyId: string;
      credentialId: string;
      authenticatedAt: Date;
      viaRecovery: boolean;
    }
  | { kind: 'registration'; userId: string; registrationId: string }
  | { kind: 'recovery'; userId: string; recoveryCaseId: string }
  | { kind: 'public' };

export type SessionPrincipal = Extract<Principal, { kind: 'session' }>;

export interface RequestWithPrincipal extends Request {
  principal?: Principal;
}

export const CurrentPrincipal = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): Principal =>
    ctx.switchToHttp().getRequest<RequestWithPrincipal>().principal ?? { kind: 'public' },
);

export const CorrelationId = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): string | null =>
    (ctx.switchToHttp().getResponse<{ locals: Record<string, unknown> }>().locals[
      'correlationId'
    ] as string | undefined) ?? null,
);

export function requireSession(p: Principal): SessionPrincipal {
  if (p.kind !== 'session') throw new Error('Route misconfigured: session principal expected');
  return p;
}

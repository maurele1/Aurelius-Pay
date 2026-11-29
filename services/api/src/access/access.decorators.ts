import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';

/**
 * Who may call a route. Routes without @Access are refused (deny by default).
 * - public: anyone
 * - registration: holder of a signup token (only to register the first passkey)
 * - recovery: holder of an approved recovery case token (only to register a replacement passkey)
 * - device-link: holder of a redeemed device-link token (only to register the portal's passkey)
 * - session: a user signed in to the customer app
 * - recent-session: same, with a recent passkey check (sensitive actions)
 * - business-session: a user signed in to the Business portal
 * - recent-business-session: same, with a recent passkey check
 * - agent-session: an agent operator signed in to the agent app (apps/agent-mobile)
 * - recent-agent-session: same, with a recent passkey check
 * - operations-session: a staff member signed in to the operations portal (apps/operations-web)
 * - recent-operations-session: same, with a recent passkey check (every approval)
 * A session opens the routes of its own audience only: customer, Business portal, agent app or
 * operations portal. Staff users (users.kind = STAFF) only ever have OPERATIONS sessions.
 */
export type AccessKind =
  | 'public'
  | 'registration'
  | 'recovery'
  | 'device-link'
  | 'session'
  | 'recent-session'
  | 'business-session'
  | 'recent-business-session'
  | 'agent-session'
  | 'recent-agent-session'
  | 'operations-session'
  | 'recent-operations-session';

export type SessionAudience = 'CUSTOMER' | 'BUSINESS' | 'AGENT' | 'OPERATIONS';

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
      audience: SessionAudience;
    }
  | { kind: 'registration'; userId: string; registrationId: string }
  | { kind: 'device-link'; userId: string; deviceLinkId: string }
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

import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { z } from 'zod';
import { inTransaction } from '../common/db.js';
import { authenticationResponse, registrationResponse, uuid } from '../common/schemas.js';
import { parseBody } from '../common/validation.js';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from './access.decorators.js';
import { SessionService } from './session.service.js';
import { WebAuthnService } from './webauthn.service.js';
import { AuditService } from '../common/audit.service.js';
import { Inject } from '@nestjs/common';
import type pg from 'pg';
import { PG_POOL } from '../tokens.js';

const registerSchema = z.strictObject({
  challenge_id: uuid,
  credential: registrationResponse,
  device_name: z.string().trim().min(1).max(64).optional(),
});
const loginSchema = z.strictObject({ challenge_id: uuid, credential: authenticationResponse });
const refreshSchema = z.strictObject({ refresh_token: z.string().min(1).max(128) });

@Controller('auth')
export class AuthController {
  constructor(
    private readonly webauthn: WebAuthnService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
  ) {}

  /**
   * First passkey (signup token), replacement passkey (recovery token), the Business portal's own
   * passkey (device-link token), or an extra one (recent session).
   */
  @Post('passkeys/registration-options')
  @Access('registration', 'recovery', 'device-link', 'recent-session', 'recent-business-session')
  @HttpCode(200)
  registrationOptions(@CurrentPrincipal() principal: Principal) {
    return this.webauthn.registrationOptions(principal);
  }

  @Post('passkeys/register')
  @Access('registration', 'recovery', 'device-link', 'recent-session', 'recent-business-session')
  @HttpCode(201)
  register(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(registerSchema, body);
    return this.webauthn.register(
      principal,
      {
        challengeId: input.challenge_id,
        response: input.credential as unknown as RegistrationResponseJSON,
        ...(input.device_name ? { deviceName: input.device_name } : {}),
      },
      correlationId,
    );
  }

  @Post('passkeys/login-options')
  @Access('public')
  @HttpCode(200)
  loginOptions() {
    return this.webauthn.loginOptions();
  }

  @Post('passkeys/login')
  @Access('public')
  @HttpCode(200)
  login(@Body() body: unknown, @CorrelationId() correlationId: string | null) {
    const input = parseBody(loginSchema, body);
    return this.webauthn.login(
      {
        challengeId: input.challenge_id,
        response: input.credential as unknown as AuthenticationResponseJSON,
      },
      correlationId,
    );
  }

  @Post('refresh')
  @Access('public')
  @HttpCode(200)
  refresh(@Body() body: unknown, @CorrelationId() correlationId: string | null) {
    return this.sessions.refresh(parseBody(refreshSchema, body).refresh_token, correlationId);
  }

  @Post('logout')
  @Access('session', 'business-session', 'agent-session', 'operations-session')
  @HttpCode(204)
  async logout(
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ): Promise<void> {
    const session = requireSession(principal);
    await inTransaction(this.pool, async (db) => {
      await this.sessions.revokeFamily(db, session.familyId, 'LOGOUT');
      await this.audit.record(
        {
          actorUserId: session.userId,
          action: 'LOGOUT',
          objectType: 'session_family',
          objectId: session.familyId,
          correlationId,
        },
        db,
      );
    });
  }
}

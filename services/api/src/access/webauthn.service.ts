import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import type { Principal, SessionAudience } from './access.decorators.js';
import { ACCESS_POLICY } from './access.policy.js';
import { BackupCodesService } from './backup-codes.service.js';
import { type SessionTokens, SessionService } from './session.service.js';

type Grant = 'REGISTRATION' | 'SESSION' | 'RECOVERY' | 'DEVICE_LINK';

interface ChallengeRow {
  id: string;
  purpose: 'REGISTER' | 'LOGIN';
  user_id: string | null;
  grant_kind: Grant | null;
  grant_ref: string | null;
  challenge: string;
}

/**
 * Passkeys (spec ch. 6). The server issues single-use, expiring challenges and verifies every
 * signature itself; a "verified" flag from the phone is never trusted.
 */
@Injectable()
export class WebAuthnService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly sessions: SessionService,
    private readonly backupCodes: BackupCodesService,
    private readonly audit: AuditService,
  ) {}

  async registrationOptions(principal: Principal) {
    const { userId, grant, grantRef } = grantOf(principal);
    const { rows } = await this.pool.query<{ webauthn_handle: string }>(
      'SELECT webauthn_handle FROM app.users WHERE id = $1',
      [userId],
    );
    const existing = await this.pool.query<{ credential_id: string; transports: string[] }>(
      'SELECT credential_id, transports FROM app.device_credentials WHERE user_id = $1 AND revoked_at IS NULL',
      [userId],
    );
    if (grant === 'REGISTRATION' && existing.rowCount) {
      throw new ApiError('CONFLICT', 'A passkey is already registered for this signup');
    }
    const handle = rows[0]!.webauthn_handle;
    const options = await generateRegistrationOptions({
      rpName: this.config.webauthn.rpName,
      rpID: this.config.webauthn.rpId,
      userID: Buffer.from(handle, 'base64url'),
      // No personal data in the passkey: the label is the opaque handle prefix.
      userName: `aurelius-${handle.slice(0, 8)}`,
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials:
        grant === 'RECOVERY'
          ? []
          : existing.rows.map((c) => ({
              id: c.credential_id,
              transports: c.transports as AuthenticatorTransportFuture[],
            })),
    });
    const challengeId = await this.storeChallenge('REGISTER', options.challenge, {
      userId,
      grant,
      grantRef,
    });
    return { challenge_id: challengeId, options };
  }

  async register(
    principal: Principal,
    input: { challengeId: string; response: RegistrationResponseJSON; deviceName?: string },
    correlationId: string | null,
  ): Promise<{ credential_id: string; session?: SessionTokens }> {
    const { userId, grant, grantRef } = grantOf(principal);
    const challenge = await this.consumeChallenge(input.challengeId, 'REGISTER');
    return inTransaction(this.pool, async (db) => {
      if (
        challenge.user_id !== userId ||
        challenge.grant_kind !== grant ||
        challenge.grant_ref !== grantRef
      ) {
        throw invalidPasskey();
      }
      const verification = await verifyRegistrationResponse({
        response: input.response,
        expectedChallenge: challenge.challenge,
        expectedOrigin: [...this.config.webauthn.origins],
        expectedRPID: this.config.webauthn.rpId,
        requireUserVerification: true,
      }).catch(() => ({ verified: false as const }));
      if (!verification.verified) throw invalidPasskey();
      // A device link creates the passkey of the portal or of the agent app: it must come from the
      // app the link was made for, never from the customer app.
      let linkAudience: SessionAudience | undefined;
      if (grant === 'DEVICE_LINK') {
        const link = await db.query<{ audience: SessionAudience }>(
          'SELECT audience FROM app.device_links WHERE id = $1',
          [grantRef],
        );
        linkAudience = link.rows[0]?.audience;
        if (
          !linkAudience ||
          this.audienceOf(verification.registrationInfo.origin) !== linkAudience
        ) {
          throw invalidPasskey();
        }
      }

      const cred = verification.registrationInfo.credential;
      const { rows } = await db
        .query<{ id: string }>(
          `INSERT INTO app.device_credentials (user_id, credential_id, public_key, sign_count, transports, device_name)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [
            userId,
            cred.id,
            Buffer.from(cred.publicKey),
            cred.counter,
            cred.transports ?? [],
            input.deviceName ?? null,
          ],
        )
        .catch((err: unknown) => {
          if ((err as { code?: string }).code === '23505') {
            throw new ApiError('CONFLICT', 'This passkey is already registered');
          }
          throw err;
        });
      const credentialRowId = rows[0]!.id;

      let session: SessionTokens | undefined;
      if (grant === 'RECOVERY') {
        // Spec ch. 6: after recovery, revoke the old keys and sessions and flag the account.
        await db.query(
          `UPDATE app.device_credentials SET revoked_at = now(), revoke_reason = 'ACCOUNT_RECOVERY'
            WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
          [userId, credentialRowId],
        );
        await this.sessions.revokeAllForUser(db, userId, 'ACCOUNT_RECOVERY');
        await this.backupCodes.revokeUnused(db, userId);
        await db.query('UPDATE app.users SET recovered_at = now() WHERE id = $1', [userId]);
        await db.query(
          `UPDATE app.recovery_cases SET status = 'COMPLETED', completed_at = now(), token_hash = NULL
            WHERE id = $1`,
          [grantRef],
        );
        session = await this.sessions.create(db, {
          userId,
          credentialId: credentialRowId,
          authenticatedAt: new Date(),
          viaRecovery: true,
        });
      } else if (grant === 'DEVICE_LINK') {
        const link = await db.query(
          `UPDATE app.device_links SET completed_at = now(), credential_id = $2
            WHERE id = $1 AND completed_at IS NULL AND cancelled_at IS NULL AND token_expires_at > now()`,
          [grantRef, credentialRowId],
        );
        if (link.rowCount !== 1) throw invalidPasskey();
        if (linkAudience === 'OPERATIONS') {
          // A staff member's first passkey activates them; a suspended one stays suspended.
          await db.query(
            `UPDATE app.staff_members SET status = 'ACTIVE', activated_at = now()
              WHERE user_id = $1 AND status = 'PENDING_PASSKEY'`,
            [userId],
          );
        }
        session = await this.sessions.create(db, {
          userId,
          credentialId: credentialRowId,
          authenticatedAt: new Date(),
          audience: linkAudience!,
        });
      } else if (grant === 'REGISTRATION') {
        session = await this.sessions.create(db, {
          userId,
          credentialId: credentialRowId,
          authenticatedAt: new Date(),
        });
      }

      await this.audit.record(
        {
          actorUserId: userId,
          action:
            grant === 'RECOVERY'
              ? 'RECOVERY_COMPLETED'
              : grant === 'DEVICE_LINK'
                ? 'DEVICE_LINK_COMPLETED'
                : 'PASSKEY_REGISTERED',
          objectType: 'device_credential',
          objectId: credentialRowId,
          correlationId,
          details: { grant },
        },
        db,
      );
      return { credential_id: credentialRowId, ...(session ? { session } : {}) };
    });
  }

  async loginOptions() {
    const options = await generateAuthenticationOptions({
      rpID: this.config.webauthn.rpId,
      userVerification: 'required',
      allowCredentials: [], // discoverable credentials: nothing to enumerate
    });
    const challengeId = await this.storeChallenge('LOGIN', options.challenge);
    return { challenge_id: challengeId, options };
  }

  async login(
    input: { challengeId: string; response: AuthenticationResponseJSON },
    correlationId: string | null,
  ): Promise<SessionTokens> {
    const challenge = await this.consumeChallenge(input.challengeId, 'LOGIN');
    return inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<{
        id: string;
        user_id: string;
        credential_id: string;
        public_key: Buffer;
        sign_count: string;
        transports: string[];
        kind: 'PERSON' | 'STAFF';
        staff_active: boolean;
      }>(
        `SELECT d.id, d.user_id, d.credential_id, d.public_key, d.sign_count, d.transports,
                u.kind,
                EXISTS (SELECT 1 FROM app.staff_members m
                         WHERE m.user_id = u.id AND m.status = 'ACTIVE') AS staff_active
           FROM app.device_credentials d JOIN app.users u ON u.id = d.user_id
          WHERE d.credential_id = $1 AND d.revoked_at IS NULL AND u.status = 'ACTIVE'
          FOR UPDATE OF d`,
        [input.response.id],
      );
      const cred = rows[0];
      if (!cred) throw invalidPasskey();

      const verification = await verifyAuthenticationResponse({
        response: input.response,
        expectedChallenge: challenge.challenge,
        expectedOrigin: [...this.config.webauthn.origins],
        expectedRPID: this.config.webauthn.rpId,
        requireUserVerification: true,
        credential: {
          id: cred.credential_id,
          publicKey: new Uint8Array(cred.public_key),
          counter: Number(cred.sign_count),
          transports: cred.transports,
        },
      }).catch(() => ({ verified: false as const }));
      if (!verification.verified) throw invalidPasskey();

      await db.query(
        'UPDATE app.device_credentials SET sign_count = $2, last_used_at = now() WHERE id = $1',
        [cred.id, verification.authenticationInfo.newCounter],
      );
      // The verified origin decides the audience: the portal opens a BUSINESS session only, the
      // agent app an AGENT session only.
      const audience = this.audienceOf(verification.authenticationInfo.origin);
      // Staff and people never cross (ADR-0013): a staff passkey opens the operations portal only,
      // and only while the staff member is active; nobody else ever opens it.
      if ((audience === 'OPERATIONS') !== (cred.kind === 'STAFF')) throw invalidPasskey();
      if (cred.kind === 'STAFF' && !cred.staff_active) throw invalidPasskey();
      const session = await this.sessions.create(db, {
        userId: cred.user_id,
        credentialId: cred.id,
        authenticatedAt: new Date(),
        audience,
      });
      await this.audit.record(
        {
          actorUserId: cred.user_id,
          action: 'LOGIN',
          objectType: 'session',
          objectId: session.session_id,
          correlationId,
          details: { audience },
        },
        db,
      );
      return session;
    });
  }

  private audienceOf(origin: string): SessionAudience {
    if (this.config.webauthn.businessOrigins.includes(origin)) return 'BUSINESS';
    if (this.config.webauthn.agentOrigins.includes(origin)) return 'AGENT';
    if (this.config.webauthn.operationsOrigins.includes(origin)) return 'OPERATIONS';
    return 'CUSTOMER';
  }

  private async storeChallenge(
    purpose: 'REGISTER' | 'LOGIN',
    challenge: string,
    bound?: { userId: string; grant: Grant; grantRef: string },
  ): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO app.webauthn_challenges (purpose, user_id, grant_kind, grant_ref, challenge, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6)) RETURNING id`,
      [
        purpose,
        bound?.userId ?? null,
        bound?.grant ?? null,
        bound?.grantRef ?? null,
        challenge,
        ACCESS_POLICY.webauthnChallengeTtlSeconds,
      ],
    );
    return rows[0]!.id;
  }

  /**
   * Single use: consumed (and committed) before verification, so a failed or replayed attempt can
   * never reuse it.
   */
  private async consumeChallenge(id: string, purpose: 'REGISTER' | 'LOGIN'): Promise<ChallengeRow> {
    const { rows } = await this.pool.query<ChallengeRow>(
      `UPDATE app.webauthn_challenges SET consumed_at = now()
        WHERE id = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now()
        RETURNING id, purpose, user_id, grant_kind, grant_ref, challenge`,
      [id, purpose],
    );
    if (!rows[0]) throw invalidPasskey();
    return rows[0];
  }
}

type AuthenticatorTransportFuture =
  'ble' | 'cable' | 'hybrid' | 'internal' | 'nfc' | 'smart-card' | 'usb';

function grantOf(principal: Principal): { userId: string; grant: Grant; grantRef: string } {
  switch (principal.kind) {
    case 'registration':
      return {
        userId: principal.userId,
        grant: 'REGISTRATION',
        grantRef: principal.registrationId,
      };
    case 'recovery':
      return { userId: principal.userId, grant: 'RECOVERY', grantRef: principal.recoveryCaseId };
    case 'device-link':
      return { userId: principal.userId, grant: 'DEVICE_LINK', grantRef: principal.deviceLinkId };
    case 'session':
      return { userId: principal.userId, grant: 'SESSION', grantRef: principal.sessionId };
    default:
      throw new ApiError('AUTHENTICATION_REQUIRED', 'Authentication required');
  }
}

function invalidPasskey(): ApiError {
  return new ApiError('AUTHENTICATION_REQUIRED', 'Passkey verification failed');
}

export function newWebAuthnHandle(): string {
  return randomBytes(32).toString('base64url');
}

import { createHmac } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { CURRENT_TERMS_VERSION, SIMULATED_LEGAL_ENTITY } from '../accounts/accounts.policy.js';
import { AccountsService } from '../accounts/accounts.service.js';
import { CountriesService } from '../accounts/countries.service.js';
import type { Principal } from '../access/access.decorators.js';
import { ACCESS_POLICY } from '../access/access.policy.js';
import { newWebAuthnHandle } from '../access/webauthn.service.js';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { newToken } from '../common/tokens.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { KycConnector } from './kyc.connector.js';

export interface CreateRegistrationInput {
  language: 'fr' | 'en';
  country: string;
  termsVersion: string;
  email?: string;
}

export interface IdentityInput {
  givenName: string;
  familyName: string;
  birthDate: string;
  documentType: 'NATIONAL_ID' | 'PASSPORT' | 'RESIDENCE_PERMIT';
  documentNumber: string;
}

/** Individual signup (spec ch. 5). No phone number, no SMS. */
@Injectable()
export class RegistrationService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly kyc: KycConnector,
    private readonly accounts: AccountsService,
    private readonly audit: AuditService,
    private readonly countries: CountriesService,
  ) {}

  async create(input: CreateRegistrationInput, correlationId: string | null) {
    const opening = await this.countries.opening(input.country);
    if (!opening) {
      throw new ApiError('VALIDATION_FAILED', 'Accounts cannot be opened in this country yet', {
        fields: ['country'],
      });
    }
    if (input.termsVersion !== CURRENT_TERMS_VERSION) {
      throw new ApiError('VALIDATION_FAILED', 'Please accept the current terms', {
        fields: ['terms_version'],
        current_terms_version: CURRENT_TERMS_VERSION,
      });
    }
    const token = newToken('reg');
    const expiresAt = new Date(Date.now() + ACCESS_POLICY.registrationTokenTtlSeconds * 1000);
    return inTransaction(this.pool, async (db) => {
      const user = await db.query<{ id: string }>(
        `INSERT INTO app.users (webauthn_handle, language, country, email, terms_version, terms_accepted_at)
         VALUES ($1, $2, $3, $4, $5, now()) RETURNING id`,
        [
          newWebAuthnHandle(),
          input.language,
          input.country,
          input.email ?? null,
          input.termsVersion,
        ],
      );
      const userId = user.rows[0]!.id;
      await db.query(
        `INSERT INTO app.payment_accounts (user_id, legal_entity, country, currency)
         VALUES ($1, $2, $3, $4)`,
        [userId, SIMULATED_LEGAL_ENTITY, input.country, opening.currency],
      );
      const reg = await db.query<{ id: string }>(
        `INSERT INTO app.registrations (user_id, token_hash, token_expires_at) VALUES ($1, $2, $3) RETURNING id`,
        [userId, token.hash, expiresAt],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'REGISTRATION_STARTED',
          objectType: 'user',
          objectId: userId,
          correlationId,
        },
        db,
      );
      return {
        registration_id: reg.rows[0]!.id,
        registration_token: token.token,
        registration_token_expires_at: expiresAt.toISOString(),
        next_step: 'REGISTER_PASSKEY' as const,
      };
    });
  }

  async submitIdentity(
    principal: Principal,
    registrationId: string,
    input: IdentityInput,
    correlationId: string | null,
  ) {
    const userId = await this.ownedRegistration(principal, registrationId);
    if (new Date(`${input.birthDate}T00:00:00Z`).getTime() >= Date.now()) {
      throw new ApiError('VALIDATION_FAILED', 'Invalid birth date', { fields: ['birth_date'] });
    }
    await inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<{ status: string; country: string }>(
        `SELECT status, country FROM app.payment_accounts WHERE user_id = $1 FOR UPDATE`,
        [userId],
      );
      const account = rows[0]!;
      if (account.status !== 'DRAFT') {
        throw new ApiError('CONFLICT', 'Identity already submitted');
      }
      const normalized = input.documentNumber.toUpperCase().replace(/[^0-9A-Z]/g, '');
      await db.query(
        `INSERT INTO app.person_profiles (user_id, given_name, family_name, birth_date, document_type,
                                          document_digest, document_last4)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          userId,
          input.givenName,
          input.familyName,
          input.birthDate,
          input.documentType,
          createHmac('sha256', this.config.pinPepper)
            .update(`doc:${input.documentType}:${normalized}`)
            .digest('hex'),
          normalized.slice(-4),
        ],
      );
      const result = await this.kyc.check({
        userId,
        country: account.country,
        documentType: input.documentType,
        birthDate: input.birthDate,
        documentNumber: normalized,
      });
      await db.query(
        `UPDATE app.payment_accounts SET status = 'VERIFICATION_PENDING', kyc_status = $2 WHERE user_id = $1`,
        [userId, result.status === 'VERIFIED' ? 'VERIFIED' : result.status],
      );
      await db.query(
        `INSERT INTO app.account_status_history (payment_account_id, from_status, to_status, reason, actor_user_id)
         SELECT id, 'DRAFT', 'VERIFICATION_PENDING', 'Identity submitted', $1 FROM app.payment_accounts WHERE user_id = $1`,
        [userId],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'IDENTITY_SUBMITTED',
          objectType: 'user',
          objectId: userId,
          correlationId,
          details: { kyc_status: result.status, simulation: result.simulation },
        },
        db,
      );
      await this.accounts.tryActivate(db, userId, correlationId);
    });
    return this.status(principal, registrationId);
  }

  async status(principal: Principal, registrationId: string) {
    const userId = await this.ownedRegistration(principal, registrationId);
    const { rows } = await this.pool.query<{
      account_id: string;
      status: string;
      kyc_status: string;
      account_number: string | null;
      has_passkey: boolean;
      has_identity: boolean;
      has_pin: boolean;
      has_backup_codes: boolean;
    }>(
      `SELECT pa.id AS account_id, pa.status, pa.kyc_status, pa.account_number,
              EXISTS (SELECT 1 FROM app.device_credentials d WHERE d.user_id = u.id AND d.revoked_at IS NULL) AS has_passkey,
              EXISTS (SELECT 1 FROM app.person_profiles p WHERE p.user_id = u.id) AS has_identity,
              EXISTS (SELECT 1 FROM app.pin_verifiers v WHERE v.user_id = u.id) AS has_pin,
              EXISTS (SELECT 1 FROM app.backup_codes b WHERE b.user_id = u.id AND b.used_at IS NULL AND b.revoked_at IS NULL) AS has_backup_codes
         FROM app.users u JOIN app.payment_accounts pa ON pa.user_id = u.id
        WHERE u.id = $1`,
      [userId],
    );
    const r = rows[0]!;
    const next = !r.has_passkey
      ? 'REGISTER_PASSKEY'
      : !r.has_identity
        ? 'SUBMIT_IDENTITY'
        : !r.has_pin
          ? 'CREATE_PIN'
          : !r.has_backup_codes
            ? 'GENERATE_BACKUP_CODES'
            : r.status === 'ACTIVE'
              ? 'DONE'
              : 'WAIT_FOR_VERIFICATION';
    return {
      registration_id: registrationId,
      account_id: r.account_id,
      account_status: r.status,
      kyc_status: r.kyc_status,
      account_number: r.account_number,
      steps: {
        passkey_registered: r.has_passkey,
        identity_submitted: r.has_identity,
        pin_created: r.has_pin,
        backup_codes_generated: r.has_backup_codes,
      },
      next_step: next,
      simulation: this.kyc.simulation,
    };
  }

  /** The registration must belong to the caller (session or signup token); otherwise NOT_FOUND. */
  private async ownedRegistration(principal: Principal, registrationId: string): Promise<string> {
    if (principal.kind !== 'session' && principal.kind !== 'registration') {
      throw new ApiError('AUTHENTICATION_REQUIRED', 'Authentication required');
    }
    const { rows } = await this.pool.query<{ user_id: string }>(
      'SELECT user_id FROM app.registrations WHERE id = $1 AND user_id = $2',
      [registrationId, principal.userId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0].user_id;
  }
}

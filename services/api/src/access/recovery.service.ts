import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { isValidAccountNumber } from '../accounts/account-number.js';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { RateLimitService } from '../common/rate-limit.service.js';
import { hashToken, newToken, tokenKind } from '../common/tokens.js';
import { PG_POOL } from '../tokens.js';
import { ACCESS_POLICY } from './access.policy.js';
import { BackupCodesService } from './backup-codes.service.js';

/**
 * Account recovery (spec ch. 6). With a backup code: an approved case whose short-lived token only
 * allows registering a replacement passkey. Without: the case waits for a human identity review
 * (operations portal, ADR-0014): support prepares, compliance approves, then the customer collects
 * the token once with the case secret they received when opening the case. Responses never reveal
 * whether an account number exists.
 */
@Injectable()
export class RecoveryService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly backupCodes: BackupCodesService,
    private readonly audit: AuditService,
    private readonly rateLimit: RateLimitService,
  ) {}

  async create(
    input: { accountNumber: string; backupCode?: string },
    correlationId: string | null,
  ) {
    const number = input.accountNumber.toUpperCase().replace(/\s/g, '');
    const recentFailures = await this.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM app.audit_events
        WHERE action = 'RECOVERY_FAILED' AND object_id = $1 AND at > now() - interval '1 hour'`,
      [number],
    );
    if (Number(recentFailures.rows[0]!.n) >= ACCESS_POLICY.recoveryAttemptsPerHour) {
      throw new ApiError('RATE_LIMITED', 'Too many attempts; try again later');
    }

    const owner = isValidAccountNumber(number)
      ? (
          await this.pool.query<{ user_id: string }>(
            `SELECT pa.user_id FROM app.payment_accounts pa JOIN app.users u ON u.id = pa.user_id
              WHERE pa.account_number = $1 AND u.status = 'ACTIVE'`,
            [number],
          )
        ).rows[0]?.user_id
      : undefined;

    if (!input.backupCode) {
      // Each review opens a case for a person to examine: a few per account number per day, counted
      // whether or not the number exists, so the answer reveals nothing (finding H-2).
      await this.rateLimit.hit(
        `recovery-review:${number}`,
        ACCESS_POLICY.recoveryReviewsPerDay,
        24 * 3600,
      );
      const secret = newToken('rcs');
      const id = await inTransaction(this.pool, async (db) => {
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO app.recovery_cases (user_id, method, status, case_secret_hash)
           VALUES ($1, 'IDENTITY_REVIEW', 'REVIEW_REQUIRED', $2)
           RETURNING id`,
          [owner ?? null, secret.hash],
        );
        // The holder is told that someone asked to recover the account (finding H-1).
        if (owner) {
          await this.audit.record(
            {
              actorUserId: null,
              action: 'RECOVERY_REQUESTED',
              objectType: 'recovery_case',
              objectId: rows[0]!.id,
              correlationId,
              details: { holder_user_id: owner, method: 'IDENTITY_REVIEW' },
            },
            db,
          );
        }
        return rows[0]!.id;
      });
      // Shown once; the same answer whether or not the number exists.
      return {
        recovery_case_id: id,
        status: 'REVIEW_REQUIRED' as const,
        case_secret: secret.token,
      };
    }

    const approved = owner
      ? await inTransaction(this.pool, async (db) => {
          if (!(await this.backupCodes.consume(db, owner, input.backupCode!))) return null;
          const token = newToken('rec');
          const expiresAt = new Date(Date.now() + ACCESS_POLICY.recoveryTokenTtlSeconds * 1000);
          const { rows } = await db.query<{ id: string }>(
            `INSERT INTO app.recovery_cases (user_id, method, status, token_hash, token_expires_at)
             VALUES ($1, 'BACKUP_CODE', 'APPROVED', $2, $3) RETURNING id`,
            [owner, token.hash, expiresAt],
          );
          await this.audit.record(
            {
              actorUserId: owner,
              action: 'RECOVERY_APPROVED',
              objectType: 'recovery_case',
              objectId: rows[0]!.id,
              correlationId,
            },
            db,
          );
          return { id: rows[0]!.id, token: token.token, expiresAt };
        })
      : null;

    if (!approved) {
      await this.audit.record({
        actorUserId: null,
        action: 'RECOVERY_FAILED',
        objectType: 'account_number',
        objectId: number,
        correlationId,
      });
      throw new ApiError(
        'ADDITIONAL_VERIFICATION_REQUIRED',
        'Recovery could not be approved; start an identity review instead',
      );
    }
    return {
      recovery_case_id: approved.id,
      status: 'APPROVED' as const,
      recovery_token: approved.token,
      recovery_token_expires_at: approved.expiresAt.toISOString(),
      next_step: 'REGISTER_PASSKEY' as const,
    };
  }

  /**
   * After two staff members approved the identity review: the recovery token, once, to the holder
   * of the case secret. Before that, or with a wrong secret, the same 404.
   */
  async collectToken(caseId: string, caseSecret: string, correlationId: string | null) {
    if (tokenKind(caseSecret) !== 'rcs') throw new ApiError('NOT_FOUND', 'Not found');
    const token = newToken('rec');
    const expiresAt = new Date(Date.now() + ACCESS_POLICY.recoveryTokenTtlSeconds * 1000);
    const { rows } = await this.pool.query<{ id: string; user_id: string }>(
      `UPDATE app.recovery_cases
          SET token_hash = $3, token_expires_at = $4, token_issued_at = now()
        WHERE id = $1 AND case_secret_hash = $2 AND method = 'IDENTITY_REVIEW'
          AND status = 'APPROVED' AND token_issued_at IS NULL
        RETURNING id, user_id`,
      [caseId, hashToken(caseSecret), token.hash, expiresAt],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    await this.audit.record({
      actorUserId: rows[0].user_id,
      action: 'RECOVERY_APPROVED',
      objectType: 'recovery_case',
      objectId: caseId,
      correlationId,
      details: { method: 'IDENTITY_REVIEW' },
    });
    return {
      recovery_case_id: caseId,
      status: 'APPROVED' as const,
      recovery_token: token.token,
      recovery_token_expires_at: expiresAt.toISOString(),
      next_step: 'REGISTER_PASSKEY' as const,
    };
  }

  /**
   * Evidence and status need the case secret, not only the case id, which staff also see
   * (finding L-3). A wrong or missing secret gets the same 404 as an unknown case.
   */
  async addEvidence(caseId: string, caseSecret: string, note: string) {
    if (tokenKind(caseSecret) !== 'rcs') throw new ApiError('NOT_FOUND', 'Not found');
    const { rows } = await this.pool.query<{ status: string }>(
      `UPDATE app.recovery_cases
          SET evidence_note = left(coalesce(evidence_note || E'\\n', '') || $3, 2000)
        WHERE id = $1 AND case_secret_hash = $2 AND status = 'REVIEW_REQUIRED' RETURNING status`,
      [caseId, hashToken(caseSecret), note],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return { recovery_case_id: caseId, status: rows[0].status };
  }

  async status(caseId: string, caseSecret: string) {
    if (tokenKind(caseSecret) !== 'rcs') throw new ApiError('NOT_FOUND', 'Not found');
    const { rows } = await this.pool.query<{ status: string }>(
      'SELECT status FROM app.recovery_cases WHERE id = $1 AND case_secret_hash = $2',
      [caseId, hashToken(caseSecret)],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return { recovery_case_id: caseId, status: rows[0].status };
  }
}

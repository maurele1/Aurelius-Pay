import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { isValidAccountNumber } from '../accounts/account-number.js';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { newToken } from '../common/tokens.js';
import { PG_POOL } from '../tokens.js';
import { ACCESS_POLICY } from './access.policy.js';
import { BackupCodesService } from './backup-codes.service.js';

/**
 * Account recovery (spec ch. 6). With a backup code: an approved case whose short-lived token only
 * allows registering a replacement passkey. Without: the case waits for a human identity review
 * (operations portal, Phase 8). Responses never reveal whether an account number exists.
 */
@Injectable()
export class RecoveryService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly backupCodes: BackupCodesService,
    private readonly audit: AuditService,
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
      const { rows } = await this.pool.query<{ id: string }>(
        `INSERT INTO app.recovery_cases (user_id, method, status) VALUES ($1, 'IDENTITY_REVIEW', 'REVIEW_REQUIRED')
         RETURNING id`,
        [owner ?? null],
      );
      return { recovery_case_id: rows[0]!.id, status: 'REVIEW_REQUIRED' as const };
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

  async addEvidence(caseId: string, note: string) {
    const { rows } = await this.pool.query<{ status: string }>(
      `UPDATE app.recovery_cases
          SET evidence_note = left(coalesce(evidence_note || E'\\n', '') || $2, 2000)
        WHERE id = $1 AND status = 'REVIEW_REQUIRED' RETURNING status`,
      [caseId, note],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return { recovery_case_id: caseId, status: rows[0].status };
  }

  async status(caseId: string) {
    const { rows } = await this.pool.query<{ status: string }>(
      'SELECT status FROM app.recovery_cases WHERE id = $1',
      [caseId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return { recovery_case_id: caseId, status: rows[0].status };
  }
}

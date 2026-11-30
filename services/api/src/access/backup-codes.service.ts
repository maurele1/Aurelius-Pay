import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { ACCESS_POLICY } from './access.policy.js';

// Crockford base32 without I, L, O, U: 16 characters = 80 bits per code.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Long single-use recovery codes (spec ch. 6). Shown once; only a peppered digest is stored. */
@Injectable()
export class BackupCodesService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  /** Replaces any previous unused codes with a new batch and returns the codes once. */
  async generate(userId: string, correlationId: string | null): Promise<string[]> {
    const codes = Array.from({ length: ACCESS_POLICY.backupCodeCount }, () => newCode());
    const batchId = randomUUID();
    await inTransaction(this.pool, async (db) => {
      await this.revokeUnused(db, userId);
      for (const code of codes) {
        await db.query(
          'INSERT INTO app.backup_codes (user_id, batch_id, code_hash) VALUES ($1, $2, $3)',
          [userId, batchId, this.digest(code)],
        );
      }
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'BACKUP_CODES_GENERATED',
          objectType: 'backup_codes',
          objectId: batchId,
          correlationId,
          details: { count: codes.length },
        },
        db,
      );
    });
    return codes;
  }

  async hasActiveCodes(userId: string, db: Queryable = this.pool): Promise<boolean> {
    const { rowCount } = await db.query(
      'SELECT 1 FROM app.backup_codes WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL LIMIT 1',
      [userId],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Marks a code used; true only the first time a valid code is presented. */
  async consume(db: Queryable, userId: string, code: string): Promise<boolean> {
    const { rowCount } = await db.query(
      `UPDATE app.backup_codes SET used_at = now()
        WHERE user_id = $1 AND code_hash = ANY($2::text[]) AND used_at IS NULL AND revoked_at IS NULL`,
      [userId, this.digests(code)],
    );
    return rowCount === 1;
  }

  async revokeUnused(db: Queryable, userId: string): Promise<void> {
    await db.query(
      `UPDATE app.backup_codes SET revoked_at = now()
        WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
      [userId],
    );
  }

  private digest(code: string, pepper: Buffer = this.config.pinPepper): string {
    const normalized = code.toUpperCase().replace(/[^0-9A-Z]/g, '');
    return createHmac('sha256', pepper).update(`backup:${normalized}`, 'utf8').digest('hex');
  }

  /** Digests under the current pepper and, during a rotation, the previous one (finding L-4). */
  private digests(code: string): string[] {
    const previous = this.config.previousPinPepper;
    return previous ? [this.digest(code), this.digest(code, previous.key)] : [this.digest(code)];
  }
}

function newCode(): string {
  let s = '';
  for (let i = 0; i < 16; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s.replace(/(.{4})(?=.)/g, '$1-');
}

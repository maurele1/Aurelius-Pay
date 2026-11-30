import { createHmac } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import argon2 from 'argon2';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { ACCESS_POLICY, pinLockAfter } from './access.policy.js';
import { checkPinStrength } from './pin-policy.js';

/**
 * PIN verifier (spec ch. 6): argon2id(HMAC-SHA256(pepper, pin)) with a per-user random salt.
 * The PIN is never logged, returned, or stored in clear; it only lives in memory for one call.
 */
@Injectable()
export class PinService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  async hasPin(userId: string, db: Queryable = this.pool): Promise<boolean> {
    const { rowCount } = await db.query('SELECT 1 FROM app.pin_verifiers WHERE user_id = $1', [
      userId,
    ]);
    return (rowCount ?? 0) > 0;
  }

  /**
   * Sets the first PIN, or replaces it after an account recovery (allowReset). Returns nothing that
   * could reveal the PIN.
   */
  async setPin(
    userId: string,
    pin: string,
    confirmation: string,
    opts: { allowReset: boolean; correlationId: string | null },
  ): Promise<void> {
    this.assertAcceptable(pin, confirmation);
    const verifier = await this.derive(pin);
    await inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<{ version: number }>(
        'SELECT version FROM app.pin_verifiers WHERE user_id = $1 FOR UPDATE',
        [userId],
      );
      if (rows[0] && !opts.allowReset) {
        throw new ApiError('CONFLICT', 'A PIN already exists; use the change PIN flow');
      }
      await db.query(
        `INSERT INTO app.pin_verifiers (user_id, verifier, pepper_version)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE
           SET verifier = EXCLUDED.verifier, pepper_version = EXCLUDED.pepper_version,
               version = app.pin_verifiers.version + 1, failed_attempts = 0,
               locked_until = NULL, blocked = false, updated_at = now()`,
        [userId, verifier, this.config.pinPepperVersion],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: rows[0] ? 'PIN_RESET_AFTER_RECOVERY' : 'PIN_CREATED',
          objectType: 'pin',
          objectId: userId,
          correlationId: opts.correlationId,
        },
        db,
      );
    });
  }

  /**
   * Voluntary change: needs the current PIN (counted as an attempt) and a recent session. The check
   * and the write happen in one transaction on the locked row, so two changes at once cannot both
   * pass on the same current PIN (finding L-5).
   */
  async changePin(
    userId: string,
    currentPin: string,
    newPin: string,
    confirmation: string,
    correlationId: string | null,
  ): Promise<void> {
    this.assertAcceptable(newPin, confirmation);
    const verifier = await this.derive(newPin);
    const outcome = await inTransaction(this.pool, async (db) => {
      const checked = await this.check(db, userId, currentPin, correlationId);
      if (checked.kind !== 'ok') return checked;
      await db.query(
        `UPDATE app.pin_verifiers
            SET verifier = $2, pepper_version = $3, version = version + 1, updated_at = now()
          WHERE user_id = $1`,
        [userId, verifier, this.config.pinPepperVersion],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'PIN_CHANGED',
          objectType: 'pin',
          objectId: userId,
          correlationId,
        },
        db,
      );
      return checked;
    });
    throwUnlessOk(outcome);
  }

  /**
   * Checks a PIN with escalating lockout. The attempt counter is per user (not per IP), and the row
   * is locked for the whole check so parallel guesses cannot bypass it. Returns the verifier version,
   * which payment proofs (Phase 3) bind to.
   */
  async verify(userId: string, pin: string, correlationId: string | null): Promise<number> {
    const outcome = await inTransaction(this.pool, (db) =>
      this.check(db, userId, pin, correlationId),
    );
    return throwUnlessOk(outcome);
  }

  /**
   * One attempt on the locked row. Never throws for a wrong PIN, so that the failure counter is
   * committed; the caller turns the outcome into an error after the transaction.
   */
  private async check(
    db: Queryable,
    userId: string,
    pin: string,
    correlationId: string | null,
  ): Promise<CheckOutcome> {
    const { rows } = await db.query<{
      verifier: string;
      pepper_version: number;
      version: number;
      failed_attempts: number;
      locked_until: Date | null;
      blocked: boolean;
    }>(
      `SELECT verifier, pepper_version, version, failed_attempts, locked_until, blocked
         FROM app.pin_verifiers WHERE user_id = $1 FOR UPDATE`,
      [userId],
    );
    const row = rows[0];
    if (!row) return { kind: 'no-pin' };
    if (row.blocked) return { kind: 'blocked' };
    if (row.locked_until && row.locked_until.getTime() > Date.now()) {
      return { kind: 'locked', until: row.locked_until };
    }

    // The verifier was made with the pepper of its version (finding L-4). An unknown version is a
    // configuration error: the attempt is not counted against the holder.
    const pepper = this.pepperFor(row.pepper_version);
    if (!pepper) {
      throw new Error(`PIN pepper version ${row.pepper_version} is not configured`);
    }
    const ok = PIN_FORMAT.test(pin) && (await argon2.verify(row.verifier, prehash(pepper, pin)));
    if (ok) {
      if (row.pepper_version !== this.config.pinPepperVersion) {
        // Rotation: re-derive with the current pepper now that the PIN is known. Same PIN, so the
        // verifier version (and any payment proof bound to it) stays.
        await db.query(
          `UPDATE app.pin_verifiers SET verifier = $2, pepper_version = $3, failed_attempts = 0,
                  locked_until = NULL
            WHERE user_id = $1`,
          [userId, await this.derive(pin), this.config.pinPepperVersion],
        );
      } else if (row.failed_attempts > 0) {
        await db.query(
          'UPDATE app.pin_verifiers SET failed_attempts = 0, locked_until = NULL WHERE user_id = $1',
          [userId],
        );
      }
      return { kind: 'ok', version: row.version };
    }

    const failures = row.failed_attempts + 1;
    const lock = pinLockAfter(failures);
    await db.query(
      `UPDATE app.pin_verifiers
          SET failed_attempts = $2,
              locked_until = CASE WHEN $3::int > 0 THEN now() + make_interval(secs => $3::int) ELSE NULL END,
              blocked = $4
        WHERE user_id = $1`,
      [userId, failures, lock === 'BLOCKED' ? 0 : lock, lock === 'BLOCKED'],
    );
    if (lock !== 0) {
      await this.audit.record(
        {
          actorUserId: userId,
          action: lock === 'BLOCKED' ? 'PIN_BLOCKED' : 'PIN_LOCKED',
          objectType: 'pin',
          objectId: userId,
          correlationId,
          details: { failures },
        },
        db,
      );
    }
    return {
      kind: 'invalid',
      remainingBeforeDelay: Math.max(0, ACCESS_POLICY.pinFailuresBeforeDelay - failures),
    };
  }

  private pepperFor(version: number): Buffer | null {
    if (version === this.config.pinPepperVersion) return this.config.pinPepper;
    const previous = this.config.previousPinPepper;
    return previous && previous.version === version ? previous.key : null;
  }

  private assertAcceptable(pin: string, confirmation: string): void {
    if (pin !== confirmation) {
      throw new ApiError('VALIDATION_FAILED', 'The two PIN entries differ', {
        fields: ['pin_confirmation'],
      });
    }
    const rejection = checkPinStrength(pin);
    if (rejection) {
      throw new ApiError('VALIDATION_FAILED', 'This PIN is too easy to guess', {
        fields: ['pin'],
        reason: rejection,
      });
    }
  }

  private derive(pin: string): Promise<string> {
    return argon2.hash(prehash(this.config.pinPepper, pin), {
      type: argon2.argon2id,
      ...ACCESS_POLICY.argon2,
    });
  }
}

type CheckOutcome =
  | { kind: 'ok'; version: number }
  | { kind: 'no-pin' }
  | { kind: 'blocked' }
  | { kind: 'locked'; until: Date }
  | { kind: 'invalid'; remainingBeforeDelay: number };

function prehash(pepper: Buffer, pin: string): Buffer {
  return createHmac('sha256', pepper).update(pin, 'utf8').digest();
}

function throwUnlessOk(outcome: CheckOutcome): number {
  switch (outcome.kind) {
    case 'ok':
      return outcome.version;
    case 'no-pin':
      throw new ApiError('IDENTITY_REQUIRED', 'Create your payment PIN first');
    case 'blocked':
      throw new ApiError('PIN_RATE_LIMITED', 'PIN blocked; use account recovery', {
        blocked: true,
      });
    case 'locked':
      throw new ApiError('PIN_RATE_LIMITED', 'Too many attempts; try again later', {
        retry_at: outcome.until.toISOString(),
      });
    case 'invalid':
      throw new ApiError('PIN_INVALID', 'Incorrect PIN', {
        attempts_before_delay: outcome.remainingBeforeDelay,
      });
  }
}

const PIN_FORMAT = /^\d{6}$/;

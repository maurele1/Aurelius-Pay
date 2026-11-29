import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { isValidAccountNumber } from '../accounts/account-number.js';
import { ApiError } from '../common/api-error.js';
import { inTransaction } from '../common/db.js';
import { PG_POOL } from '../tokens.js';
import { PAYMENTS_POLICY } from './payments.policy.js';

export function maskAccountNumber(number: string): string {
  return `${number.slice(0, 4)} •••• ${number.slice(-4)}`;
}

/** "Awa N." : enough to recognize the person, not their full identity (spec ch. 7). */
export function displayName(given: string, family: string): string {
  return `${given} ${family.slice(0, 1).toUpperCase()}.`;
}

/**
 * POST /beneficiary-lookups (spec ch. 7 "Préparation"). The answer never says why a number is
 * unusable (unknown, closed, restricted, other currency), so it cannot be used to probe accounts,
 * and lookups are rate limited per user.
 */
@Injectable()
export class BeneficiariesService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async lookup(userId: string, rawNumber: string) {
    const number = rawNumber.replace(/\s+/g, '').toUpperCase();
    if (!isValidAccountNumber(number)) {
      throw new ApiError('VALIDATION_FAILED', 'Invalid account number', {
        fields: ['account_number'],
      });
    }
    // Count and record under one per-user lock, so concurrent lookups cannot exceed the cap.
    const { target, name, masked, inserted } = await inTransaction(this.pool, async (db) => {
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('beneficiary-lookup:' || $1, 0))",
        [userId],
      );
      const recent = await db.query<{ n: string }>(
        `SELECT count(*) AS n FROM app.beneficiary_lookups
          WHERE requester_user_id = $1 AND created_at > now() - interval '1 hour'`,
        [userId],
      );
      if (Number(recent.rows[0]!.n) >= PAYMENTS_POLICY.beneficiaryLookupsPerHour) {
        throw new ApiError('RATE_LIMITED', 'Too many lookups; try again later');
      }

      const { rows } = await db.query<{
        id: string;
        currency: string;
        given_name: string;
        family_name: string;
      }>(
        `SELECT pa.id, pa.currency, pp.given_name, pp.family_name
           FROM app.payment_accounts pa
           JOIN app.users u ON u.id = pa.user_id AND u.status = 'ACTIVE'
           JOIN app.person_profiles pp ON pp.user_id = pa.user_id
          WHERE pa.account_number = $1 AND pa.status = 'ACTIVE'`,
        [number],
      );
      const target = rows[0];
      const name = target ? displayName(target.given_name, target.family_name) : null;
      const masked = target ? maskAccountNumber(number) : null;
      const inserted = await db.query<{ id: string; expires_at: Date }>(
        `INSERT INTO app.beneficiary_lookups (requester_user_id, payee_account_id, display_name, masked_number, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5)) RETURNING id, expires_at`,
        [userId, target?.id ?? null, name, masked, PAYMENTS_POLICY.beneficiaryLookupTtlSeconds],
      );
      return { target, name, masked, inserted };
    });
    if (!target) {
      throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive payments');
    }
    return {
      beneficiary_lookup_id: inserted.rows[0]!.id,
      display_name: name,
      account_number_masked: masked,
      currency: target.currency,
      expires_at: inserted.rows[0]!.expires_at.toISOString(),
    };
  }
}

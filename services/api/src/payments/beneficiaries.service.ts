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

  /**
   * By account number, which is also the AP code of a person or a business (ADR-0018). A business
   * is found only while the AP card is open (`quick_pay_enabled`) and is then paid as a merchant.
   */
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
          WHERE requester_user_id = $1 AND source IN ('ACCOUNT_NUMBER', 'MERCHANT_ACCOUNT')
            AND created_at > now() - interval '1 hour'`,
        [userId],
      );
      if (Number(recent.rows[0]!.n) >= PAYMENTS_POLICY.beneficiaryLookupsPerHour) {
        throw new ApiError('RATE_LIMITED', 'Too many lookups; try again later');
      }

      const { rows } = await db.query<{
        id: string;
        currency: string;
        given_name: string | null;
        family_name: string | null;
        org_name: string | null;
      }>(
        `SELECT pa.id, pa.currency, pp.given_name, pp.family_name, NULL AS org_name
           FROM app.payment_accounts pa
           JOIN app.users u ON u.id = pa.user_id AND u.status = 'ACTIVE'
           JOIN app.person_profiles pp ON pp.user_id = pa.user_id
          WHERE pa.account_number = $1 AND pa.status = 'ACTIVE'
         UNION ALL
         SELECT pa.id, pa.currency, NULL, NULL, coalesce(o.trade_name, o.legal_name)
           FROM app.payment_accounts pa
           JOIN app.organizations o ON o.id = pa.organization_id AND o.status = 'ACTIVE'
          WHERE pa.account_number = $1 AND pa.status = 'ACTIVE'
            AND EXISTS (SELECT 1 FROM app.feature_flags
                         WHERE key = 'quick_pay_enabled' AND enabled)`,
        [number],
      );
      const target = rows[0];
      const name = !target
        ? null
        : target.org_name !== null
          ? target.org_name
          : displayName(target.given_name!, target.family_name!);
      const masked = target ? maskAccountNumber(number) : null;
      const inserted = await db.query<{ id: string; expires_at: Date }>(
        `INSERT INTO app.beneficiary_lookups (requester_user_id, payee_account_id, display_name,
           masked_number, expires_at, source)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), $6) RETURNING id, expires_at`,
        [
          userId,
          target?.id ?? null,
          name,
          masked,
          PAYMENTS_POLICY.beneficiaryLookupTtlSeconds,
          target?.org_name != null ? 'MERCHANT_ACCOUNT' : 'ACCOUNT_NUMBER',
        ],
      );
      return { target, name, masked, inserted };
    });
    if (!target) {
      throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive payments');
    }
    const business = target.org_name !== null;
    return {
      beneficiary_lookup_id: inserted.rows[0]!.id,
      display_name: name,
      account_number_masked: masked,
      currency: target.currency,
      expires_at: inserted.rows[0]!.expires_at.toISOString(),
      merchant: business,
      account_kind: business ? 'BUSINESS' : 'PERSONAL',
    };
  }

  /**
   * POST /beneficiary-lookups with a payment request (ADR-0019): only its targeted payer, while it
   * is open. Names who asks and fixes the amount; the payer still gets a quote and uses the PIN.
   */
  async lookupRequest(userId: string, requestId: string) {
    const { rows } = await this.pool.query<{
      payee_account_id: string;
      account_number: string;
      currency: string;
      amount_minor: string;
      reason: string | null;
      org_name: string | null;
      given_name: string | null;
      family_name: string | null;
    }>(
      `SELECT r.payee_account_id, pe.account_number, r.currency, r.amount_minor, r.reason,
              coalesce(o.trade_name, o.legal_name) AS org_name, pp.given_name, pp.family_name
         FROM app.payment_requests r
         JOIN app.payment_accounts pa ON pa.id = r.payer_account_id AND pa.user_id = $2
         JOIN app.payment_accounts pe ON pe.id = r.payee_account_id AND pe.status = 'ACTIVE'
         LEFT JOIN app.organizations o ON o.id = pe.organization_id
         LEFT JOIN app.person_profiles pp ON pp.user_id = pe.user_id
        WHERE r.id = $1 AND r.status = 'OPEN' AND r.expires_at > now()
          AND (pe.organization_id IS NULL OR o.status = 'ACTIVE')
          AND EXISTS (SELECT 1 FROM app.feature_flags
                       WHERE key = 'payment_requests_enabled' AND enabled)`,
      [requestId, userId],
    );
    const target = rows[0];
    if (!target) {
      throw new ApiError('CONFLICT', 'This payment request cannot be paid', {
        reason: 'REQUEST_NOT_PAYABLE',
      });
    }
    const business = target.org_name !== null;
    const name = business ? target.org_name! : displayName(target.given_name!, target.family_name!);
    const masked = maskAccountNumber(target.account_number);
    const inserted = await this.pool.query<{ id: string; expires_at: Date }>(
      `INSERT INTO app.beneficiary_lookups (requester_user_id, payee_account_id, display_name,
         masked_number, expires_at, source, payment_request_id)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), 'PAYMENT_REQUEST', $6)
       RETURNING id, expires_at`,
      [
        userId,
        target.payee_account_id,
        name,
        masked,
        PAYMENTS_POLICY.beneficiaryLookupTtlSeconds,
        requestId,
      ],
    );
    return {
      beneficiary_lookup_id: inserted.rows[0]!.id,
      display_name: name,
      account_number_masked: masked,
      currency: target.currency,
      expires_at: inserted.rows[0]!.expires_at.toISOString(),
      merchant: business,
      account_kind: business ? 'BUSINESS' : 'PERSONAL',
      payment_request: {
        request_id: requestId,
        amount_minor: target.amount_minor,
        reason: target.reason,
      },
    };
  }

  /**
   * POST /beneficiary-lookups with a proximity session (ADR-0020): only the participant the
   * session names as payer, from the device they joined with, once the direction is set and while
   * its window is open. Names the partner who receives and the amount they asked, if any; the
   * payer still gets a quote and uses the PIN.
   */
  async lookupProximity(p: { userId: string; credentialId: string }, sessionId: string) {
    const { rows } = await this.pool.query<{
      payee_account_id: string;
      account_number: string;
      currency: string;
      amount_minor: string | null;
      org_name: string | null;
      given_name: string | null;
      family_name: string | null;
    }>(
      `SELECT s.payee_account_id, pe.account_number, s.currency, s.amount_minor,
              coalesce(o.trade_name, o.legal_name) AS org_name, pp.given_name, pp.family_name
         FROM app.proximity_sessions s
         JOIN app.payment_accounts pa ON pa.id = s.payer_account_id AND pa.user_id = $2
         JOIN app.payment_accounts pe ON pe.id = s.payee_account_id AND pe.status = 'ACTIVE'
         LEFT JOIN app.organizations o ON o.id = pe.organization_id
         LEFT JOIN app.person_profiles pp ON pp.user_id = pe.user_id
        WHERE s.id = $1 AND s.status = 'READY' AND s.expires_at > now()
          AND $3 = CASE WHEN s.initiator_user_id = $2 THEN s.initiator_credential_id
                        ELSE s.joiner_credential_id END
          AND (pe.organization_id IS NULL OR o.status = 'ACTIVE')
          AND EXISTS (SELECT 1 FROM app.feature_flags
                       WHERE key = 'proximity_sessions_enabled' AND enabled)`,
      [sessionId, p.userId, p.credentialId],
    );
    const target = rows[0];
    if (!target) {
      throw new ApiError('CONFLICT', 'This session is no longer active', {
        reason: 'SESSION_NOT_ACTIVE',
      });
    }
    const business = target.org_name !== null;
    const name = business ? target.org_name! : displayName(target.given_name!, target.family_name!);
    const masked = maskAccountNumber(target.account_number);
    const inserted = await this.pool.query<{ id: string; expires_at: Date }>(
      `INSERT INTO app.beneficiary_lookups (requester_user_id, payee_account_id, display_name,
         masked_number, expires_at, source, proximity_session_id)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), 'PROXIMITY', $6)
       RETURNING id, expires_at`,
      [
        p.userId,
        target.payee_account_id,
        name,
        masked,
        PAYMENTS_POLICY.beneficiaryLookupTtlSeconds,
        sessionId,
      ],
    );
    return {
      beneficiary_lookup_id: inserted.rows[0]!.id,
      display_name: name,
      account_number_masked: masked,
      currency: target.currency,
      expires_at: inserted.rows[0]!.expires_at.toISOString(),
      merchant: business,
      account_kind: business ? 'BUSINESS' : 'PERSONAL',
      proximity: { session_id: sessionId, amount_minor: target.amount_minor },
    };
  }

  /**
   * POST /beneficiary-lookups with a merchant location (its static QR, spec ch. 8). The QR only
   * names the payee: the customer still enters the amount, gets a quote and confirms with the PIN.
   */
  async lookupLocation(userId: string, locationId: string) {
    const { rows } = await this.pool.query<{
      account_id: string;
      account_number: string;
      currency: string;
      org_name: string;
      location_name: string;
    }>(
      `SELECT pa.id AS account_id, pa.account_number, pa.currency,
              coalesce(o.trade_name, o.legal_name) AS org_name, l.name AS location_name
         FROM app.merchant_locations l
         JOIN app.organizations o ON o.id = l.organization_id AND o.status = 'ACTIVE'
         JOIN app.payment_accounts pa ON pa.organization_id = o.id AND pa.status = 'ACTIVE'
        WHERE l.id = $1 AND l.status = 'ACTIVE' AND 'SALES' = ANY (l.services)`,
      [locationId],
    );
    const target = rows[0];
    if (!target) {
      throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive payments');
    }
    const name = `${target.org_name} · ${target.location_name}`;
    const masked = maskAccountNumber(target.account_number);
    const inserted = await this.pool.query<{ id: string; expires_at: Date }>(
      `INSERT INTO app.beneficiary_lookups (requester_user_id, payee_account_id, display_name,
         masked_number, expires_at, source, merchant_location_id)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), 'MERCHANT_LOCATION', $6)
       RETURNING id, expires_at`,
      [
        userId,
        target.account_id,
        name,
        masked,
        PAYMENTS_POLICY.beneficiaryLookupTtlSeconds,
        locationId,
      ],
    );
    return {
      beneficiary_lookup_id: inserted.rows[0]!.id,
      display_name: name,
      account_number_masked: masked,
      currency: target.currency,
      expires_at: inserted.rows[0]!.expires_at.toISOString(),
      merchant: true,
      account_kind: 'BUSINESS',
    };
  }
}

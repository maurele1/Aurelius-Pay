import { randomInt } from 'node:crypto';
import {
  type AuthenticationResponseJSON,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { ApiError } from '../common/api-error.js';
import type { Queryable } from '../common/audit.service.js';
import type { AppConfig } from '../config.js';
import { LedgerError } from '../ledger/ledger.errors.js';
import { displayName, maskAccountNumber } from '../payments/beneficiaries.service.js';
import { applyRate, type Rounding } from '../payments/pricing.js';
import { agentLimitsFor } from './agents.policy.js';
import type { TillRow } from './tills.service.js';

/** Shared by cash deposits and withdrawals (spec ch. 11; ADR-0008, ADR-0009). */

export type CashOperationType = 'CASH_DEPOSIT' | 'CASH_WITHDRAWAL';

export interface CustomerRow {
  id: string;
  user_id: string;
  status: string;
  country: string;
  currency: string;
  ledger_account_id: string | null;
  account_number: string;
  given_name: string;
  family_name: string;
}

export const CUSTOMER_SELECT = `
  SELECT pa.id, pa.user_id, pa.status, pa.country, pa.currency, pa.ledger_account_id, pa.account_number,
         pp.given_name, pp.family_name
    FROM app.payment_accounts pa JOIN app.person_profiles pp ON pp.user_id = pa.user_id`;

export function recipientView(c: CustomerRow) {
  return {
    display_name: displayName(c.given_name, c.family_name),
    account_number_masked: maskAccountNumber(c.account_number),
  };
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A public reference such as `DP-…`, `WD-…` or `DS-…` (crypto-random, unique in the database). */
export function newReference(prefix: 'DP' | 'WD' | 'DS' | 'SC'): string {
  return `${prefix}-${Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')}`;
}

export async function orgCountry(db: Queryable, orgId: string): Promise<string> {
  const { rows } = await db.query<{ country: string }>(
    'SELECT country FROM app.organizations WHERE id = $1',
    [orgId],
  );
  return rows[0]!.country;
}

export interface CommissionRule {
  id: string;
  fixed_minor: string;
  rate_bp: number;
  cap_minor: string | null;
  rounding: Rounding;
  placeholder: boolean;
}

/** The one approved commission rule in force; none (or several) is an error, never zero. */
export async function commissionRule(
  db: Queryable,
  config: AppConfig,
  operation: CashOperationType,
  country: string,
  currency: string,
): Promise<CommissionRule> {
  const { rows } = await db.query<CommissionRule>(
    `SELECT id, fixed_minor::text, rate_bp, cap_minor::text, rounding, placeholder
       FROM app.agent_commission_rules
      WHERE operation_type = $4 AND country = $1 AND currency = $2
        AND approved_by IS NOT NULL
        AND effective_from <= now() AND (effective_to IS NULL OR effective_to > now())
        AND ($3 OR NOT placeholder)`,
    [country, currency, config.appEnv !== 'production', operation],
  );
  if (rows.length !== 1) {
    throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
      component: 'COMMISSION',
    });
  }
  return rows[0]!;
}

export function commissionOf(rule: CommissionRule, principal: bigint): bigint {
  let c = BigInt(rule.fixed_minor) + applyRate(principal, rule.rate_bp, rule.rounding);
  if (rule.cap_minor !== null && c > BigInt(rule.cap_minor)) c = BigInt(rule.cap_minor);
  return c;
}

/** Statuses in which an operation counts against the agent's limits. */
const ENGAGED = `('ACCEPTED', 'DELIVERY_IN_PROGRESS', 'DELIVERY_DECLARED', 'COMPLETED', 'DISPUTED')`;

/**
 * Spec ch. 11: per operation, per point and day, per till, per operator and day; deposits and
 * withdrawals together. The caller holds the point's row lock, so the totals are stable.
 */
export async function checkAgentLimits(
  db: Queryable,
  till: TillRow,
  principal: bigint,
): Promise<void> {
  const limits = agentLimitsFor(await orgCountry(db, till.organization_id), till.currency);
  if (!limits) {
    throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
      component: 'AGENT_LIMITS',
    });
  }
  const exceeded = (limit: string, max: bigint, used: bigint) =>
    new ApiError('LIMIT_EXCEEDED', 'This operation exceeds an agent limit', {
      limit,
      max_minor: max.toString(),
      used_minor: used.toString(),
    });
  if (principal > limits.perOperationMinor) {
    throw exceeded('AGENT_PER_OPERATION', limits.perOperationMinor, 0n);
  }
  const { rows } = await db.query<{ point: string; till: string; operator: string }>(
    `WITH tz AS (SELECT app.country_time_zone(o.country) AS name
                   FROM app.agent_points p JOIN app.organizations o ON o.id = p.organization_id
                  WHERE p.location_id = $1),
          day AS (SELECT (date_trunc('day', now() AT TIME ZONE tz.name) AT TIME ZONE tz.name) AS start
                    FROM tz)
     SELECT
       (SELECT coalesce(sum(principal_minor), 0) FROM app.cash_operations, day
         WHERE location_id = $1 AND status IN ${ENGAGED}
           AND coalesce(accepted_at, completed_at) >= day.start)::text AS point,
       (SELECT coalesce(sum(principal_minor), 0) FROM app.cash_operations
         WHERE till_id = $2 AND status IN ${ENGAGED})::text AS till,
       (SELECT coalesce(sum(principal_minor), 0) FROM app.cash_operations, day
         WHERE operator_user_id = $3 AND status IN ${ENGAGED}
           AND coalesce(accepted_at, completed_at) >= day.start)::text AS operator`,
    [till.location_id, till.id, till.operator_user_id],
  );
  const used = rows[0]!;
  const check = (limit: string, max: bigint, u: string) => {
    if (BigInt(u) + principal > max) throw exceeded(limit, max, BigInt(u));
  };
  check('AGENT_POINT_DAILY', limits.pointDailyMinor, used.point);
  check('AGENT_TILL', limits.tillMinor, used.till);
  check('AGENT_OPERATOR_DAILY', limits.operatorDailyMinor, used.operator);
}

export interface CashProofRow {
  id: string;
  deposit_quote_id: string | null;
  withdrawal_quote_id: string | null;
  credential_id: string;
  quote_hash: string;
  pin_token_hash: string;
  pin_version: number;
  challenge: string;
  live: boolean;
}

/** The passkey of the session's device signs the challenge, from one of the allowed origins. */
export async function verifyCashAssertion(
  db: Queryable,
  config: AppConfig,
  proof: CashProofRow,
  response: AuthenticationResponseJSON,
  origins: readonly string[],
  refused: () => ApiError,
): Promise<void> {
  const { rows } = await db.query<{
    credential_id: string;
    public_key: Buffer;
    sign_count: string;
    transports: string[];
  }>(
    `SELECT credential_id, public_key, sign_count, transports FROM app.device_credentials
      WHERE id = $1 AND revoked_at IS NULL`,
    [proof.credential_id],
  );
  const cred = rows[0];
  if (!cred || response.id !== cred.credential_id) throw refused();
  const verification = await verifyAuthenticationResponse({
    response,
    expectedChallenge: proof.challenge,
    expectedOrigin: [...origins],
    expectedRPID: config.webauthn.rpId,
    requireUserVerification: true,
    credential: {
      id: cred.credential_id,
      publicKey: new Uint8Array(cred.public_key),
      counter: Number(cred.sign_count),
      transports: cred.transports,
    },
  }).catch(() => ({ verified: false as const }));
  if (!verification.verified) throw refused();
  await db.query(
    'UPDATE app.device_credentials SET sign_count = GREATEST(sign_count, $2), last_used_at = now() WHERE id = $1',
    [proof.credential_id, verification.authenticationInfo.newCounter],
  );
}

/** Origins of the customer app only (neither the Business portal nor the agent app). */
export function customerOrigins(config: AppConfig): string[] {
  const other = new Set([...config.webauthn.businessOrigins, ...config.webauthn.agentOrigins]);
  return config.webauthn.origins.filter((o) => !other.has(o));
}

export function noFloat(): ApiError {
  // TC-C01: no credit without the agent's electronic float.
  return new ApiError('INSUFFICIENT_FUNDS', "The agent's float cannot cover this deposit", {
    reason: 'AGENT_FLOAT',
  });
}

export async function floatCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof LedgerError && err.code === 'INSUFFICIENT_FUNDS') throw noFloat();
    if (err instanceof LedgerError && err.code === 'ACCOUNT_RESTRICTED') {
      throw new ApiError('AGENT_UNAVAILABLE', 'This agent cannot serve operations now');
    }
    throw err;
  }
}

import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { FeatureFlagsService } from '../common/feature-flags.service.js';
import { RateLimitService } from '../common/rate-limit.service.js';
import { displayName } from '../payments/beneficiaries.service.js';
import { PG_POOL } from '../tokens.js';
import { PROXIMITY_POLICY } from './proximity.policy.js';

export type Channel = 'QR' | 'BLE';
export type Role = 'PAY' | 'RECEIVE';

/** Who acts: a person, from one device (the passkey of their session). */
export interface Participant {
  userId: string;
  credentialId: string;
}

/** Crockford base32: no I, L, O, U, easy to read aloud and to put in a QR or a radio payload. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const REFERENCE = /^PX[0-9A-HJKMNP-TV-Z]{20}$/;
const QR_PREFIX = 'aurelius:meet?v=1&ref=';

/** An opaque rendezvous reference: 100 random bits, no name, no AP code, no amount. */
export function newReference(): string {
  const bytes = randomBytes(20);
  let out = 'PX';
  // 256 is a multiple of 32: every character is uniform.
  for (const b of bytes) out += ALPHABET[b & 31];
  return out;
}

export function referenceHash(reference: string): string {
  return createHash('sha256').update(reference).digest('hex');
}

interface SessionRow {
  id: string;
  channel: Channel;
  status: 'WAITING' | 'PAIRED' | 'READY' | 'COMPLETED' | 'CANCELLED';
  initiator_user_id: string;
  initiator_account_id: string;
  initiator_credential_id: string;
  joiner_user_id: string | null;
  joiner_account_id: string | null;
  joiner_credential_id: string | null;
  initiator_role: Role | null;
  joiner_role: Role | null;
  payer_account_id: string | null;
  payee_account_id: string | null;
  currency: string;
  amount_minor: string | null;
  expires_at: Date;
  created_at: Date;
  expired: boolean;
  i_org: string | null;
  i_given: string;
  i_family: string;
  j_org: string | null;
  j_given: string | null;
  j_family: string | null;
  order_id: string | null;
  order_status: string | null;
  in_flight: boolean;
}

const SELECT = `
  SELECT s.*, s.expires_at <= now() AS expired,
         coalesce(io.trade_name, io.legal_name) AS i_org, ipp.given_name AS i_given,
         ipp.family_name AS i_family,
         coalesce(jo.trade_name, jo.legal_name) AS j_org, jpp.given_name AS j_given,
         jpp.family_name AS j_family,
         lo.id AS order_id, lo.status AS order_status,
         EXISTS (SELECT 1 FROM app.payment_orders po
                  WHERE po.proximity_session_id = s.id
                    AND po.status IN ('AWAITING_REVIEW', 'AUTHORIZED', 'PROCESSING')) AS in_flight
    FROM app.proximity_sessions s
    JOIN app.payment_accounts ia ON ia.id = s.initiator_account_id
    LEFT JOIN app.organizations io ON io.id = ia.organization_id
    JOIN app.person_profiles ipp ON ipp.user_id = s.initiator_user_id
    LEFT JOIN app.payment_accounts ja ON ja.id = s.joiner_account_id
    LEFT JOIN app.organizations jo ON jo.id = ja.organization_id
    LEFT JOIN app.person_profiles jpp ON jpp.user_id = s.joiner_user_id
    LEFT JOIN LATERAL (SELECT o.id, o.status FROM app.payment_orders o
                        WHERE o.proximity_session_id = s.id
                        ORDER BY o.created_at DESC, o.id DESC LIMIT 1) lo ON true`;

/**
 * Proximity sessions of the AP card (guide p. 11-12, ADR-0020). Each person opens "Nearby" under
 * their own session; one shows an opaque reference (QR now, Bluetooth later), the other presents
 * it. The server pairs them, shows each the other's verified identity and fixes one direction.
 * Nothing here moves money: the payer then gets a quote (POST /beneficiary-lookups with the
 * session) and confirms with the PIN and passkey.
 */
@Injectable()
export class ProximityService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly flags: FeatureFlagsService,
    private readonly rateLimit: RateLimitService,
    private readonly audit: AuditService,
  ) {}

  async create(
    p: Participant,
    input: { channel: Channel; accountId?: string | undefined },
    correlationId: string | null,
  ) {
    await this.requireChannel(input.channel);
    await this.rateLimit.hit(`proximity:create:${p.userId}`, PROXIMITY_POLICY.createsPerHour, 3600);
    const reference = newReference();
    const id = await inTransaction(this.pool, async (db) => {
      const account = await actingAccount(db, p.userId, input.accountId);
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO app.proximity_sessions (reference_hash, channel, initiator_user_id,
           initiator_account_id, initiator_credential_id, currency, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7)) RETURNING id`,
        [
          referenceHash(reference),
          input.channel,
          p.userId,
          account.id,
          p.credentialId,
          account.currency,
          PROXIMITY_POLICY.pairingSeconds,
        ],
      );
      await this.record(db, p, 'PROXIMITY_SESSION_OPENED', rows[0]!.id, correlationId, {
        channel: input.channel,
      });
      return rows[0]!.id;
    });
    // The reference is shown once, to its initiator; only its hash is stored.
    return {
      ...(await this.get(p, id)),
      reference,
      qr_payload: input.channel === 'QR' ? `${QR_PREFIX}${reference}` : null,
    };
  }

  /**
   * The second person presents the reference. Unknown, expired, already joined or their own: the
   * same NOT_FOUND, so a reference cannot be probed and no partner is falsely confirmed (T24).
   */
  async join(
    p: Participant,
    input: { reference: string; accountId?: string | undefined },
    correlationId: string | null,
  ) {
    await this.flags.require('proximity_sessions_enabled');
    await this.rateLimit.hit(`proximity:join:${p.userId}`, PROXIMITY_POLICY.joinsPerHour, 3600);
    if (!REFERENCE.test(input.reference)) {
      throw new ApiError('VALIDATION_FAILED', 'Invalid reference', { fields: ['reference'] });
    }
    const id = await inTransaction(this.pool, async (db) => {
      const s = (
        await db.query<SessionRow>(`${SELECT} WHERE s.reference_hash = $1 FOR UPDATE OF s`, [
          referenceHash(input.reference),
        ])
      ).rows[0];
      if (!s) throw notFound();
      // Presented again by the same person and device: the same answer.
      if (s.joiner_user_id === p.userId && s.joiner_credential_id === p.credentialId) return s.id;
      if (s.status !== 'WAITING' || s.expired || s.initiator_user_id === p.userId) {
        throw notFound();
      }
      if (s.channel === 'BLE') await this.flags.require('proximity_ble_enabled', db);
      const account = await actingAccount(db, p.userId, input.accountId);
      if (account.currency !== s.currency) {
        throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot be used with this partner');
      }
      await db.query(
        `UPDATE app.proximity_sessions
            SET status = 'PAIRED', joiner_user_id = $2, joiner_account_id = $3,
                joiner_credential_id = $4, expires_at = now() + make_interval(secs => $5),
                updated_at = now()
          WHERE id = $1`,
        [s.id, p.userId, account.id, p.credentialId, PROXIMITY_POLICY.pairingSeconds],
      );
      await this.record(db, p, 'PROXIMITY_SESSION_JOINED', s.id, correlationId);
      return s.id;
    });
    return this.get(p, id);
  }

  async get(p: Participant, id: string) {
    return this.view(await this.find(this.pool, p, id), p);
  }

  /**
   * Pay or Receive. The server keeps one direction: if the partner already chose the same role,
   * the choice is refused and nothing is set (T10); once the two roles are complementary, the
   * payer and the payee are fixed and the payer may ask for a quote.
   */
  async chooseRole(
    p: Participant,
    id: string,
    input: { role: Role; amountMinor?: bigint | undefined },
    correlationId: string | null,
  ) {
    await this.flags.require('proximity_sessions_enabled');
    if (input.role === 'PAY' && input.amountMinor !== undefined) {
      throw new ApiError('VALIDATION_FAILED', 'Only the receiver asks an amount', {
        fields: ['amount_minor'],
      });
    }
    await inTransaction(this.pool, async (db) => {
      const s = await this.find(db, p, id, true);
      const initiator = s.initiator_user_id === p.userId;
      const mine = initiator ? s.initiator_role : s.joiner_role;
      const partner = initiator ? s.joiner_role : s.initiator_role;
      if (s.status === 'READY' || s.status === 'COMPLETED') {
        const sameAmount =
          input.amountMinor === undefined || input.amountMinor.toString() === s.amount_minor;
        if (mine === input.role && sameAmount) return;
        throw new ApiError('CONFLICT', 'The direction of this session is already set', {
          reason: 'DIRECTION_ALREADY_SET',
        });
      }
      if (s.status !== 'PAIRED' || s.expired) throw notActive(s);
      if (partner === input.role) {
        throw new ApiError('CONFLICT', 'Your partner chose the same role', {
          reason: 'SAME_ROLE',
          partner_role: partner,
        });
      }
      const myAccount = initiator ? s.initiator_account_id : s.joiner_account_id!;
      if (input.role === 'PAY') {
        // Only a personal account pays, as everywhere else in AP.
        const own = await db.query(
          `SELECT 1 FROM app.payment_accounts
            WHERE id = $1 AND user_id = $2 AND organization_id IS NULL`,
          [myAccount, p.userId],
        );
        if (!own.rowCount) {
          throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot send payments');
        }
      }
      const amount =
        input.role === 'RECEIVE'
          ? (input.amountMinor?.toString() ?? null)
          : partner === 'RECEIVE'
            ? s.amount_minor
            : null;
      const roles = initiator ? [input.role, partner] : [partner, input.role];
      if (partner) {
        const partnerAccount = initiator ? s.joiner_account_id! : s.initiator_account_id;
        const [payer, payee] =
          input.role === 'PAY' ? [myAccount, partnerAccount] : [partnerAccount, myAccount];
        await db.query(
          `UPDATE app.proximity_sessions
              SET status = 'READY', initiator_role = $2, joiner_role = $3, amount_minor = $4,
                  payer_account_id = $5, payee_account_id = $6,
                  expires_at = now() + make_interval(secs => $7), updated_at = now()
            WHERE id = $1`,
          [s.id, roles[0], roles[1], amount, payer, payee, PROXIMITY_POLICY.paymentWindowSeconds],
        );
      } else {
        await db.query(
          `UPDATE app.proximity_sessions
              SET initiator_role = $2, joiner_role = $3, amount_minor = $4, updated_at = now()
            WHERE id = $1`,
          [s.id, roles[0], roles[1], amount],
        );
      }
      await this.record(db, p, 'PROXIMITY_ROLE_CHOSEN', s.id, correlationId, {
        role: input.role,
        direction_set: partner !== null,
      });
    });
    return this.get(p, id);
  }

  /** Either participant leaves. A payment already engaged is never erased. */
  async cancel(p: Participant, id: string, correlationId: string | null) {
    await inTransaction(this.pool, async (db) => {
      const s = await this.find(db, p, id, true);
      if (s.status === 'CANCELLED') return;
      if (s.status === 'COMPLETED') throw notActive(s);
      if (s.in_flight) throw paymentInProgress();
      await db.query('SAVEPOINT close_session');
      try {
        await db.query(
          `UPDATE app.proximity_sessions
              SET status = 'CANCELLED', closed_at = now(), updated_at = now()
            WHERE id = $1`,
          [s.id],
        );
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT close_session');
        // The database guard: a payment of this session was engaged meanwhile.
        if ((err as { code?: string }).code === 'AP020') throw paymentInProgress();
        throw err;
      }
      await this.record(db, p, 'PROXIMITY_SESSION_CANCELLED', s.id, correlationId);
    });
    return this.get(p, id);
  }

  private async requireChannel(channel: Channel) {
    await this.flags.require('proximity_sessions_enabled');
    if (channel === 'BLE') await this.flags.require('proximity_ble_enabled');
  }

  /** Only the two participants, each from the device they joined with; anyone else: NOT_FOUND. */
  private async find(db: Queryable, p: Participant, id: string, lock = false) {
    const { rows } = await db.query<SessionRow>(
      `${SELECT}
        WHERE s.id = $1
          AND ((s.initiator_user_id = $2 AND s.initiator_credential_id = $3)
            OR (s.joiner_user_id = $2 AND s.joiner_credential_id = $3))
       ${lock ? 'FOR UPDATE OF s' : ''}`,
      [id, p.userId, p.credentialId],
    );
    if (!rows[0]) throw notFound();
    return rows[0];
  }

  private record(
    db: Queryable,
    p: Participant,
    action: string,
    id: string,
    correlationId: string | null,
    details?: Record<string, string | number | boolean | null>,
  ) {
    return this.audit.record(
      {
        actorUserId: p.userId,
        action,
        objectType: 'proximity_session',
        objectId: id,
        correlationId,
        ...(details ? { details } : {}),
      },
      db,
    );
  }

  private view(s: SessionRow, p: Participant) {
    const initiator = s.initiator_user_id === p.userId;
    const joined = s.joiner_user_id !== null;
    const myAccount = initiator ? s.initiator_account_id : s.joiner_account_id;
    const partnerIdentity = initiator
      ? identity(s.j_org, s.j_given, s.j_family)
      : identity(s.i_org, s.i_given, s.i_family);
    return {
      session_id: s.id,
      channel: s.channel,
      status: effectiveStatus(s),
      side: initiator ? 'INITIATOR' : 'JOINER',
      me: {
        role: initiator ? s.initiator_role : s.joiner_role,
        account_kind: (initiator ? s.i_org : s.j_org) !== null ? 'BUSINESS' : 'PERSONAL',
      },
      // Shown only once the server has accepted both participants (guide p. 11).
      partner:
        joined && partnerIdentity
          ? { ...partnerIdentity, role: initiator ? s.joiner_role : s.initiator_role }
          : null,
      direction: s.payer_account_id ? (s.payer_account_id === myAccount ? 'PAY' : 'RECEIVE') : null,
      amount_minor: s.amount_minor,
      currency: s.currency,
      // The same financial reference on both phones (T11).
      order: s.order_id ? { order_id: s.order_id, status: s.order_status } : null,
      expires_at: s.expires_at.toISOString(),
      created_at: s.created_at.toISOString(),
    };
  }
}

function identity(org: string | null, given: string | null, family: string | null) {
  if (org !== null) return { display_name: org, account_kind: 'BUSINESS' as const };
  if (given === null || family === null) return null;
  return { display_name: displayName(given, family), account_kind: 'PERSONAL' as const };
}

/** EXPIRED is computed: an open session past its window, with no payment started through it. */
function effectiveStatus(s: SessionRow) {
  const open = s.status === 'WAITING' || s.status === 'PAIRED' || s.status === 'READY';
  return open && s.expired && !s.order_id ? 'EXPIRED' : s.status;
}

/** The account a participant acts for: their own, or a business where they sell. */
async function actingAccount(db: Queryable, userId: string, accountId: string | undefined) {
  const { rows } = await db.query<{ id: string; currency: string }>(
    accountId === undefined
      ? `SELECT pa.id, pa.currency FROM app.payment_accounts pa
          WHERE pa.user_id = $1 AND pa.status = 'ACTIVE' ORDER BY pa.created_at LIMIT 1`
      : `SELECT pa.id, pa.currency FROM app.payment_accounts pa
          WHERE pa.id = $2 AND pa.status = 'ACTIVE'
            AND (pa.user_id = $1 OR EXISTS (
                  SELECT 1 FROM app.organization_memberships m
                    JOIN app.organizations o ON o.id = m.organization_id AND o.status = 'ACTIVE'
                   WHERE m.organization_id = pa.organization_id AND m.user_id = $1
                     AND m.revoked_at IS NULL AND m.role IN ('OWNER', 'MANAGER', 'CASHIER')))`,
    accountId === undefined ? [userId] : [userId, accountId],
  );
  if (!rows[0]) throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot be used here');
  return rows[0];
}

function notFound(): ApiError {
  return new ApiError('NOT_FOUND', 'Not found');
}

function notActive(s: SessionRow): ApiError {
  return new ApiError('CONFLICT', 'This session is no longer active', {
    reason: 'SESSION_NOT_ACTIVE',
    session_status: effectiveStatus(s),
  });
}

function paymentInProgress(): ApiError {
  return new ApiError('CONFLICT', 'A payment of this session is in progress', {
    reason: 'PAYMENT_IN_PROGRESS',
  });
}

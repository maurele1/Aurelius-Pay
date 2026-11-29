import { createHash, randomInt } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { newToken } from '../common/tokens.js';
import { PG_POOL } from '../tokens.js';
import type { SessionPrincipal } from './access.decorators.js';
import { ACCESS_POLICY } from './access.policy.js';

/** Crockford base32 without I, L, O, U: easy to read on a phone and type on a computer. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 10; // 50 random bits, valid 5 minutes, single use

export function newLinkCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** Accepts the code with or without the dash, any case; I/L → 1 and O → 0 as Crockford reads them. */
export function normalizeLinkCode(input: string): string | undefined {
  const c = input.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (c.length !== CODE_LENGTH || [...c].some((ch) => !ALPHABET.includes(ch))) return undefined;
  return c;
}

export function linkCodeHash(normalized: string): string {
  return createHash('sha256').update(`device-link:${normalized}`, 'utf8').digest('hex');
}

/**
 * Device links (ADR-0005): the customer app, after a fresh passkey check, shows a one-time code.
 * Typed on a computer, the code gives a short token whose only use is to register that computer's
 * own passkey for the Business portal, or an agent's phone its own passkey for the agent app
 * (ADR-0008). The customer passkey and PIN never leave the customer's phone.
 */
@Injectable()
export class DeviceLinksService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly audit: AuditService,
  ) {}

  async create(
    principal: SessionPrincipal,
    audience: 'BUSINESS' | 'AGENT',
    correlationId: string | null,
  ) {
    const code = newLinkCode();
    return inTransaction(this.pool, async (db) => {
      // One pending link at a time: a new code cancels the previous unused ones.
      await db.query(
        `UPDATE app.device_links SET cancelled_at = now()
          WHERE user_id = $1 AND completed_at IS NULL AND cancelled_at IS NULL`,
        [principal.userId],
      );
      const { rows } = await db.query<{ id: string; expires_at: Date }>(
        `INSERT INTO app.device_links (user_id, created_by_session, audience, code_hash, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
         RETURNING id, expires_at`,
        [
          principal.userId,
          principal.sessionId,
          audience,
          linkCodeHash(normalizeLinkCode(code)!),
          ACCESS_POLICY.deviceLinkCodeTtlSeconds,
        ],
      );
      const link = rows[0]!;
      await this.audit.record(
        {
          actorUserId: principal.userId,
          action: 'DEVICE_LINK_CREATED',
          objectType: 'device_link',
          objectId: link.id,
          correlationId,
          details: { audience },
        },
        db,
      );
      return {
        device_link_id: link.id,
        code,
        audience,
        expires_at: link.expires_at.toISOString(),
      };
    });
  }

  /** Single use: a second redemption, an expired or cancelled code all fail the same way. */
  async redeem(rawCode: string, correlationId: string | null) {
    const normalized = normalizeLinkCode(rawCode);
    const invalid = () => new ApiError('AUTHENTICATION_REQUIRED', 'Invalid or expired code');
    if (!normalized) throw invalid();
    const token = newToken('lnk');
    const { rows } = await this.pool.query<{ id: string; user_id: string; token_expires_at: Date }>(
      `UPDATE app.device_links l
          SET redeemed_at = now(), token_hash = $2,
              token_expires_at = now() + make_interval(secs => $3)
         FROM app.users u
        WHERE l.code_hash = $1 AND u.id = l.user_id AND u.status = 'ACTIVE'
          AND l.redeemed_at IS NULL AND l.cancelled_at IS NULL AND l.expires_at > now()
        RETURNING l.id, l.user_id, l.token_expires_at`,
      [linkCodeHash(normalized), token.hash, ACCESS_POLICY.deviceLinkTokenTtlSeconds],
    );
    const link = rows[0];
    if (!link) throw invalid();
    await this.audit.record({
      actorUserId: link.user_id,
      action: 'DEVICE_LINK_REDEEMED',
      objectType: 'device_link',
      objectId: link.id,
      correlationId,
    });
    return { link_token: token.token, expires_at: link.token_expires_at.toISOString() };
  }
}

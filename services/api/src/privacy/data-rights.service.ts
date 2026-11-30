import { randomInt } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction, isUniqueViolation } from '../common/db.js';
import { enqueueOutbox } from '../payments/views.js';
import { PG_POOL } from '../tokens.js';
import { PRIVACY_POLICY, RETENTION_MATRIX } from './privacy.policy.js';

export type DataRightsKind = 'RECTIFICATION' | 'ERASURE';

export interface DataRightsRow {
  id: string;
  reference: string;
  user_id: string;
  kind: DataRightsKind;
  details: string;
  status: 'OPEN' | 'ANSWERED' | 'REJECTED';
  answer: string | null;
  created_at: Date;
  decided_at: Date | null;
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const newReference = () =>
  `DR-${Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')}`;

const iso = (d: Date | null) => d?.toISOString() ?? null;

/**
 * The holder's data rights (spec ch. 21, law 2024/017; ADR-0016).
 *
 * - Access and portability: a self-service export of what the platform holds about the person,
 *   audited. No document number (only its last 4), no secret, no other person's data beyond what
 *   the person's own history already shows them.
 * - Rectification and erasure: recorded with a reference and answered by compliance. An erasure
 *   never removes what must be kept (RETENTION_MATRIX); the answer says what was done.
 */
@Injectable()
export class DataRightsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly audit: AuditService,
  ) {}

  async export(userId: string, correlationId: string | null) {
    const user = await this.pool.query<{
      language: string;
      country: string;
      email: string | null;
      terms_version: string;
      terms_accepted_at: Date | null;
      recovered_at: Date | null;
      created_at: Date;
    }>(
      `SELECT language, country, email, terms_version, terms_accepted_at, recovered_at, created_at
         FROM app.users WHERE id = $1`,
      [userId],
    );
    const u = user.rows[0];
    if (!u) throw new ApiError('NOT_FOUND', 'Not found');
    const profile = await this.pool.query<{
      given_name: string;
      family_name: string;
      birth_date: string;
      document_type: string;
      document_last4: string;
      submitted_at: Date;
    }>(
      `SELECT given_name, family_name, birth_date::text AS birth_date, document_type, document_last4,
              submitted_at FROM app.person_profiles WHERE user_id = $1`,
      [userId],
    );
    const accounts = await this.pool.query<{
      id: string;
      account_number: string | null;
      status: string;
      country: string;
      currency: string;
      kyc_status: string;
      ledger_account_id: string | null;
      posted: string | null;
      held: string | null;
      activated_at: Date | null;
      created_at: Date;
    }>(
      `SELECT pa.id, pa.account_number, pa.status, pa.country, pa.currency, pa.kyc_status,
              pa.ledger_account_id, b.posted_minor::text AS posted, b.held_minor::text AS held,
              pa.activated_at, pa.created_at
         FROM app.payment_accounts pa
         LEFT JOIN ledger.account_balances b ON b.account_id = pa.ledger_account_id
        WHERE pa.user_id = $1 AND pa.organization_id IS NULL ORDER BY pa.created_at`,
      [userId],
    );
    const movements = await this.pool.query<{
      account_id: string;
      posted_at: Date;
      reference: string;
      side: string;
      amount_minor: string;
      currency: string;
      business_ref: string | null;
    }>(
      // The wallet's own ledger lines: the authoritative record of every movement.
      `SELECT pa.id AS account_id, t.posted_at, t.reference, e.side::text, e.amount_minor::text,
              e.currency, e.business_ref
         FROM app.payment_accounts pa
         JOIN ledger.journal_entries e ON e.account_id = pa.ledger_account_id
         JOIN ledger.journal_transactions t ON t.id = e.transaction_id
        WHERE pa.user_id = $1 AND pa.organization_id IS NULL
        ORDER BY t.posted_at, e.id
        LIMIT $2`,
      [userId, PRIVACY_POLICY.exportMaxMovements],
    );
    const devices = await this.pool.query<{
      device_name: string | null;
      created_at: Date;
      last_used_at: Date | null;
      revoked_at: Date | null;
    }>(
      `SELECT device_name, created_at, last_used_at, revoked_at FROM app.device_credentials
        WHERE user_id = $1 ORDER BY created_at`,
      [userId],
    );
    const events = await this.pool.query<{ action: string; at: Date }>(
      `SELECT action, at FROM app.audit_events WHERE actor_user_id = $1 ORDER BY at DESC LIMIT $2`,
      [userId, PRIVACY_POLICY.exportMaxEvents],
    );
    const requests = await this.list(userId);
    const p = profile.rows[0];
    await this.audit.record({
      actorUserId: userId,
      action: 'PERSONAL_DATA_EXPORTED',
      objectType: 'user',
      objectId: userId,
      correlationId,
    });
    return {
      format_version: 1,
      generated_at: new Date().toISOString(),
      user: {
        language: u.language,
        country: u.country,
        email: u.email,
        terms_version: u.terms_version,
        terms_accepted_at: iso(u.terms_accepted_at),
        recovered_at: iso(u.recovered_at),
        created_at: u.created_at.toISOString(),
      },
      identity: p
        ? {
            given_name: p.given_name,
            family_name: p.family_name,
            birth_date: p.birth_date,
            document_type: p.document_type,
            // The full number is never stored in clear; only its last 4 characters are kept.
            document_last4: p.document_last4,
            submitted_at: p.submitted_at.toISOString(),
          }
        : null,
      accounts: accounts.rows.map((a) => ({
        id: a.id,
        account_number: a.account_number,
        status: a.status,
        country: a.country,
        currency: a.currency,
        kyc_status: a.kyc_status,
        posted_minor: a.posted,
        held_minor: a.held,
        activated_at: iso(a.activated_at),
        created_at: a.created_at.toISOString(),
      })),
      movements: movements.rows.map((m) => ({
        account_id: m.account_id,
        posted_at: m.posted_at.toISOString(),
        reference: m.reference,
        side: m.side,
        amount_minor: m.amount_minor,
        currency: m.currency,
        business_ref: m.business_ref,
      })),
      movements_truncated: movements.rows.length === PRIVACY_POLICY.exportMaxMovements,
      devices: devices.rows.map((d) => ({
        device_name: d.device_name,
        created_at: d.created_at.toISOString(),
        last_used_at: iso(d.last_used_at),
        revoked_at: iso(d.revoked_at),
      })),
      security_events: events.rows.map((e) => ({ action: e.action, at: e.at.toISOString() })),
      data_rights_requests: requests.requests,
      retention: RETENTION_MATRIX,
      simulation: true,
    };
  }

  async create(
    userId: string,
    kind: DataRightsKind,
    details: string,
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      // One lock per person, so two requests at once cannot both pass the open-request cap.
      await db.query('SELECT 1 FROM app.users WHERE id = $1 FOR UPDATE', [userId]);
      const open = await db.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM app.data_rights_requests WHERE user_id = $1 AND status = 'OPEN'`,
        [userId],
      );
      if (Number(open.rows[0]!.n) >= PRIVACY_POLICY.maxOpenRequests) {
        throw new ApiError('CONFLICT', 'Too many requests are still open', {
          reason: 'TOO_MANY_OPEN_REQUESTS',
        });
      }
      let row: DataRightsRow | undefined;
      for (let attempt = 0; !row; attempt++) {
        try {
          await db.query('SAVEPOINT dr_ref');
          const { rows } = await db.query<DataRightsRow>(
            `INSERT INTO app.data_rights_requests (reference, user_id, kind, details)
             VALUES ($1, $2, $3, $4) RETURNING *`,
            [newReference(), userId, kind, details],
          );
          row = rows[0]!;
        } catch (err) {
          await db.query('ROLLBACK TO SAVEPOINT dr_ref');
          if (!isUniqueViolation(err) || attempt >= 4) throw err;
        }
      }
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'DATA_RIGHTS_REQUESTED',
          objectType: 'data_rights_request',
          objectId: row.id,
          correlationId,
          details: { kind },
        },
        db,
      );
      return requestView(row);
    });
  }

  async list(userId: string) {
    const { rows } = await this.pool.query<DataRightsRow>(
      'SELECT * FROM app.data_rights_requests WHERE user_id = $1 ORDER BY created_at DESC',
      [userId],
    );
    return { requests: rows.map(requestView) };
  }

  // ---- compliance's answer (called by the cases service, decision already recorded) ----

  async load(db: Queryable, id: string, lock: boolean): Promise<DataRightsRow | null> {
    const { rows } = await db.query<DataRightsRow>(
      `SELECT * FROM app.data_rights_requests WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
    return rows[0] ?? null;
  }

  /** The note is the answer the holder reads: what was corrected, erased or kept, and why. */
  async decide(db: Queryable, r: DataRightsRow, decision: 'ANSWER' | 'REJECT', answer: string) {
    await db.query(
      `UPDATE app.data_rights_requests SET status = $2, answer = $3, decided_at = now() WHERE id = $1`,
      [r.id, decision === 'ANSWER' ? 'ANSWERED' : 'REJECTED', answer],
    );
    await enqueueOutbox(db, {
      topic: 'data_rights.answered',
      aggregateType: 'data_rights_request',
      aggregateId: r.id,
      dedupeKey: `${r.id}:answered`,
      payload: { user_id: r.user_id, reference: r.reference },
    });
  }
}

export function requestView(r: DataRightsRow) {
  return {
    id: r.id,
    reference: r.reference,
    kind: r.kind,
    details: r.details,
    status: r.status,
    answer: r.answer,
    created_at: r.created_at.toISOString(),
    decided_at: iso(r.decided_at),
  };
}

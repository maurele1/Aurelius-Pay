import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { newReference } from '../agents/cash-common.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { enqueueOutbox } from '../payments/views.js';
import { PG_POOL } from '../tokens.js';
import { SUPPORT_POLICY, type SubjectKind, type Topic } from './support.policy.js';

interface CaseRow {
  id: string;
  reference: string;
  customer_user_id: string;
  subject_kind: SubjectKind;
  subject_id: string | null;
  topic: Topic;
  status: 'OPEN' | 'IN_PROGRESS' | 'ANSWERED' | 'CLOSED';
  closed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * Support cases (spec ch. 23 "Assistance client", ADR-0023). The customer opens a case about one
 * of their operations, or a general question, and exchanges messages with support. Nothing here
 * moves money or changes an operation: a claim for money is a dispute.
 */
@Injectable()
export class SupportService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly audit: AuditService,
  ) {}

  /** POST /support-cases */
  async open(
    userId: string,
    input: {
      subjectKind: SubjectKind;
      subjectId?: string | undefined;
      topic: Topic;
      message: string;
    },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      if ((input.subjectKind === 'NONE') !== (input.subjectId === undefined)) {
        throw new ApiError('VALIDATION_FAILED', 'Name the operation, or none', {
          fields: ['subject_id'],
        });
      }
      // Serialize a person's openings so the limit holds under concurrency.
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('support:' || $1, 0))`, [
        userId,
      ]);
      const own = await db.query<{ own: boolean }>(
        'SELECT app.support_subject_is_own($1, $2, $3) AS own',
        [userId, input.subjectKind, input.subjectId ?? null],
      );
      // Someone else's operation, or one that does not exist: the same answer.
      if (!own.rows[0]!.own) throw new ApiError('NOT_FOUND', 'Not found');
      const open = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.support_cases
          WHERE customer_user_id = $1 AND status <> 'CLOSED'`,
        [userId],
      );
      if (open.rows[0]!.n >= SUPPORT_POLICY.maxOpenCasesPerCustomer) {
        throw new ApiError('CONFLICT', 'Too many open cases; add to an open one', {
          reason: 'TOO_MANY_OPEN_CASES',
        });
      }
      const row = (
        await db.query<CaseRow>(
          `INSERT INTO app.support_cases (reference, customer_user_id, subject_kind, subject_id, topic)
           VALUES ($1, $2, $3, $4, $5) RETURNING *`,
          [newReference('SC'), userId, input.subjectKind, input.subjectId ?? null, input.topic],
        )
      ).rows[0]!;
      await db.query(
        `INSERT INTO app.support_messages (case_id, author_user_id, from_staff, body)
         VALUES ($1, $2, false, $3)`,
        [row.id, userId, input.message],
      );
      await enqueueOutbox(db, {
        topic: 'support.opened',
        aggregateType: 'support_case',
        aggregateId: row.id,
        dedupeKey: row.id,
        payload: { support_case_id: row.id, user_id: userId },
      });
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'SUPPORT_CASE_OPENED',
          objectType: 'support_case',
          objectId: row.id,
          correlationId,
          details: { subject_kind: row.subject_kind, topic: row.topic },
        },
        db,
      );
      return this.view(db, row);
    });
  }

  /** GET /support-cases: the person's own cases, newest first. */
  async list(userId: string) {
    const { rows } = await this.pool.query<CaseRow>(
      `SELECT * FROM app.support_cases WHERE customer_user_id = $1
        ORDER BY created_at DESC LIMIT 100`,
      [userId],
    );
    return { support_cases: rows.map((r) => this.summary(r)) };
  }

  /** GET /support-cases/{id} */
  async get(userId: string, id: string) {
    const row = await this.own(this.pool, userId, id);
    return this.view(this.pool, row);
  }

  /** POST /support-cases/{id}/messages: the customer answers; the case goes back to support. */
  async reply(userId: string, id: string, message: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      const row = await this.own(db, userId, id, true);
      if (row.status === 'CLOSED') {
        throw new ApiError('CONFLICT', 'This case is closed; open a new one', {
          status: row.status,
        });
      }
      const count = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.support_messages WHERE case_id = $1 AND NOT from_staff`,
        [row.id],
      );
      if (count.rows[0]!.n >= SUPPORT_POLICY.maxCustomerMessagesPerCase) {
        throw new ApiError('RATE_LIMITED', 'Too many messages in this case');
      }
      await db.query(
        `INSERT INTO app.support_messages (case_id, author_user_id, from_staff, body)
         VALUES ($1, $2, false, $3)`,
        [row.id, userId, message],
      );
      const updated = (
        await db.query<CaseRow>(
          `UPDATE app.support_cases
              SET status = CASE WHEN status = 'ANSWERED' THEN 'IN_PROGRESS' ELSE status END,
                  updated_at = now()
            WHERE id = $1 RETURNING *`,
          [row.id],
        )
      ).rows[0]!;
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'SUPPORT_CASE_MESSAGE',
          objectType: 'support_case',
          objectId: row.id,
          correlationId,
        },
        db,
      );
      return this.view(db, updated);
    });
  }

  private async own(db: Queryable, userId: string, id: string, lock = false): Promise<CaseRow> {
    const { rows } = await db.query<CaseRow>(
      `SELECT * FROM app.support_cases WHERE id = $1 AND customer_user_id = $2${lock ? ' FOR UPDATE' : ''}`,
      [id, userId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }

  private summary(r: CaseRow) {
    return {
      support_case_id: r.id,
      reference: r.reference,
      subject_kind: r.subject_kind,
      subject_id: r.subject_id,
      topic: r.topic,
      status: r.status,
      created_at: r.created_at.toISOString(),
      updated_at: r.updated_at.toISOString(),
      closed_at: r.closed_at?.toISOString() ?? null,
    };
  }

  private async view(db: Queryable, r: CaseRow) {
    // The customer sees support's answers by role, never the staff member's name.
    const messages = await db.query<{ from_staff: boolean; body: string; created_at: Date }>(
      `SELECT from_staff, body, created_at FROM app.support_messages
        WHERE case_id = $1 ORDER BY created_at, id`,
      [r.id],
    );
    return {
      ...this.summary(r),
      messages: messages.rows.map((m) => ({
        from: m.from_staff ? 'SUPPORT' : 'ME',
        body: m.body,
        created_at: m.created_at.toISOString(),
      })),
      /** Spec ch. 23: support never asks for the PIN or a code. */
      never_asked: ['PIN', 'WITHDRAWAL_CODE', 'BACKUP_CODE'],
      response_time: { status: 'NOT_CONFIGURED', decision: 'DEC-17' },
    };
  }
}

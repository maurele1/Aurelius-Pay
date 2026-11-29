import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { PG_POOL } from '../tokens.js';

export type Queryable = Pick<pg.ClientBase, 'query'>;

export interface AuditEntry {
  actorUserId: string | null;
  action: string;
  objectType: string;
  objectId?: string | null;
  correlationId?: string | null;
  /** Never put a PIN, token, backup code or document number here. */
  details?: Record<string, string | number | boolean | null>;
}

/** Append-only audit trail (spec ch. 17 AuditEvent). */
@Injectable()
export class AuditService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async record(entry: AuditEntry, db: Queryable = this.pool): Promise<void> {
    await db.query(
      `INSERT INTO app.audit_events (actor_user_id, action, object_type, object_id, correlation_id, details)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        entry.actorUserId,
        entry.action,
        entry.objectType,
        entry.objectId ?? null,
        entry.correlationId ?? null,
        JSON.stringify(entry.details ?? {}),
      ],
    );
  }
}

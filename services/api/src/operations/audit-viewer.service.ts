import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../common/audit.service.js';
import { PG_POOL } from '../tokens.js';
import { OPERATIONS_POLICY } from './operations.policy.js';

export interface AuditFilter {
  from?: string | undefined;
  to?: string | undefined;
  action?: string | undefined;
  actor?: string | undefined;
  object_type?: string | undefined;
  object_id?: string | undefined;
  before?: string | undefined;
}
export interface AccessFilter {
  from?: string | undefined;
  to?: string | undefined;
  staff?: string | undefined;
  subject?: string | undefined;
  case_type?: string | undefined;
  before?: string | undefined;
}

interface EventRow {
  id: string;
  at: Date;
  actor_user_id: string | null;
  actor_name: string | null;
  action: string;
  object_type: string;
  object_id: string | null;
  correlation_id: string | null;
  details: Record<string, unknown>;
}
interface AccessRow {
  id: string;
  at: Date;
  staff_user_id: string;
  staff_name: string;
  subject_user_id: string;
  case_type: string;
  case_id: string;
  purpose: string;
}

/**
 * The audit trail for auditors (spec ch. 16, 21): actions and staff access to customer data, read
 * only, newest first, with a CSV export. Audit rows hold identifiers and codes, never a PIN, a
 * token, a document number or a name of a customer; each reading and each export is itself audited.
 */
@Injectable()
export class AuditViewerService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly audit: AuditService,
  ) {}

  async events(userId: string, f: AuditFilter, correlationId: string | null) {
    await this.requireAuditor(userId);
    const rows = await this.eventRows(f, OPERATIONS_POLICY.auditPageSize);
    await this.logged(userId, 'OPS_AUDIT_VIEWED', 'audit_events', f, correlationId);
    return { events: rows.map(eventView), next_before: nextBefore(rows) };
  }

  async access(userId: string, f: AccessFilter, correlationId: string | null) {
    await this.requireAuditor(userId);
    const rows = await this.accessRows(f, OPERATIONS_POLICY.auditPageSize);
    await this.logged(userId, 'OPS_AUDIT_VIEWED', 'staff_access_log', f, correlationId);
    return { entries: rows.map(accessView), next_before: nextBefore(rows) };
  }

  async exportEvents(userId: string, f: AuditFilter, correlationId: string | null) {
    await this.requireAuditor(userId);
    const rows = await this.eventRows(f, OPERATIONS_POLICY.auditExportMaxRows);
    await this.logged(userId, 'OPS_AUDIT_EXPORTED', 'audit_events', f, correlationId, rows.length);
    return toCsv(
      [
        'id',
        'at',
        'actor_user_id',
        'actor_name',
        'action',
        'object_type',
        'object_id',
        'correlation_id',
        'details',
      ],
      rows.map((r) => [
        r.id,
        r.at.toISOString(),
        r.actor_user_id,
        r.actor_name,
        r.action,
        r.object_type,
        r.object_id,
        r.correlation_id,
        JSON.stringify(r.details),
      ]),
    );
  }

  async exportAccess(userId: string, f: AccessFilter, correlationId: string | null) {
    await this.requireAuditor(userId);
    const rows = await this.accessRows(f, OPERATIONS_POLICY.auditExportMaxRows);
    await this.logged(
      userId,
      'OPS_AUDIT_EXPORTED',
      'staff_access_log',
      f,
      correlationId,
      rows.length,
    );
    return toCsv(
      [
        'id',
        'at',
        'staff_user_id',
        'staff_name',
        'subject_user_id',
        'case_type',
        'case_id',
        'purpose',
      ],
      rows.map((r) => [
        r.id,
        r.at.toISOString(),
        r.staff_user_id,
        r.staff_name,
        r.subject_user_id,
        r.case_type,
        r.case_id,
        r.purpose,
      ]),
    );
  }

  private async eventRows(f: AuditFilter, limit: number) {
    const { rows } = await this.pool.query<EventRow>(
      `SELECT e.id::text, e.at, e.actor_user_id, m.display_name AS actor_name, e.action,
              e.object_type, e.object_id, e.correlation_id, e.details
         FROM app.audit_events e
         LEFT JOIN app.staff_members m ON m.user_id = e.actor_user_id
        WHERE ($1::timestamptz IS NULL OR e.at >= $1) AND ($2::timestamptz IS NULL OR e.at < $2)
          AND ($3::text IS NULL OR e.action = $3) AND ($4::uuid IS NULL OR e.actor_user_id = $4)
          AND ($5::text IS NULL OR e.object_type = $5) AND ($6::text IS NULL OR e.object_id = $6)
          AND ($7::bigint IS NULL OR e.id < $7)
        ORDER BY e.id DESC LIMIT $8`,
      [
        f.from ?? null,
        f.to ?? null,
        f.action ?? null,
        f.actor ?? null,
        f.object_type ?? null,
        f.object_id ?? null,
        f.before ?? null,
        limit,
      ],
    );
    return rows;
  }

  private async accessRows(f: AccessFilter, limit: number) {
    const { rows } = await this.pool.query<AccessRow>(
      `SELECT l.id::text, l.at, l.staff_user_id, m.display_name AS staff_name, l.subject_user_id,
              l.case_type, l.case_id, l.purpose
         FROM app.staff_access_log l JOIN app.staff_members m ON m.user_id = l.staff_user_id
        WHERE ($1::timestamptz IS NULL OR l.at >= $1) AND ($2::timestamptz IS NULL OR l.at < $2)
          AND ($3::uuid IS NULL OR l.staff_user_id = $3) AND ($4::uuid IS NULL OR l.subject_user_id = $4)
          AND ($5::text IS NULL OR l.case_type = $5) AND ($6::bigint IS NULL OR l.id < $6)
        ORDER BY l.id DESC LIMIT $7`,
      [
        f.from ?? null,
        f.to ?? null,
        f.staff ?? null,
        f.subject ?? null,
        f.case_type ?? null,
        f.before ?? null,
        limit,
      ],
    );
    return rows;
  }

  private async logged(
    userId: string,
    action: 'OPS_AUDIT_VIEWED' | 'OPS_AUDIT_EXPORTED',
    objectType: string,
    filters: AuditFilter | AccessFilter,
    correlationId: string | null,
    rows?: number,
  ) {
    await this.audit.record({
      actorUserId: userId,
      action,
      objectType,
      correlationId,
      // The filters used (identifiers and dates only), as flat details.
      details: {
        ...Object.fromEntries(
          Object.entries(filters).filter((e): e is [string, string] => typeof e[1] === 'string'),
        ),
        ...(rows === undefined ? {} : { rows }),
      },
    });
  }

  private async requireAuditor(userId: string) {
    const { rowCount } = await this.pool.query(
      `SELECT 1 FROM app.staff_role_grants g JOIN app.staff_members m ON m.user_id = g.staff_user_id
        WHERE g.staff_user_id = $1 AND g.role = 'AUDITOR' AND g.revoked_at IS NULL AND m.status = 'ACTIVE'`,
      [userId],
    );
    if (rowCount !== 1) throw new ApiError('PERMISSION_DENIED', 'Permission denied');
  }
}

const eventView = (r: EventRow) => ({
  id: r.id,
  at: r.at.toISOString(),
  actor: r.actor_user_id ? { user_id: r.actor_user_id, staff_name: r.actor_name } : null,
  action: r.action,
  object_type: r.object_type,
  object_id: r.object_id,
  correlation_id: r.correlation_id,
  details: r.details,
});

const accessView = (r: AccessRow) => ({
  id: r.id,
  at: r.at.toISOString(),
  staff: { staff_user_id: r.staff_user_id, display_name: r.staff_name },
  subject_user_id: r.subject_user_id,
  case_type: r.case_type,
  case_id: r.case_id,
  purpose: r.purpose,
});

const nextBefore = (rows: Array<{ id: string }>) =>
  rows.length === OPERATIONS_POLICY.auditPageSize ? rows[rows.length - 1]!.id : null;

/**
 * RFC 4180 CSV. A cell that a spreadsheet would run as a formula (=, +, -, @, tab, CR) is
 * prefixed with an apostrophe.
 */
export function toCsv(header: string[], rows: Array<Array<string | null>>): string {
  const cell = (v: string | null) => {
    let s = v ?? '';
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

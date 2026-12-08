import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { PG_POOL } from '../tokens.js';
import type { StaffRole } from './staff.js';

/** The circuits an emergency stop applies to (same list as app.circuits). */
export const CIRCUITS = [
  'INTERNAL_TRANSFER',
  'MERCHANT_PAYMENT',
  'BILL_PAYMENT',
  'GROUP_CONTRIBUTION',
  'REFUND',
  'CASH_DEPOSIT',
  'CASH_WITHDRAWAL',
  'PAYROLL',
  // Funding from outside (ADR-0028): used from the diaspora plan's steps 2 to 4.
  'MOBILE_MONEY_TOPUP',
  'CARD_TOPUP',
  'INBOUND_TRANSFER',
] as const;
export type Circuit = (typeof CIRCUITS)[number];

/** Who may stop a circuit at once (one person). Reopening is a CIRCUIT_REOPEN request. */
export const CIRCUIT_STOPPERS: readonly StaffRole[] = ['FRAUD', 'FINANCE'];
/** Every active staff member reads the circuits' state: support explains it to customers. */
const READERS: readonly StaffRole[] = [
  'SUPPORT',
  'COMPLIANCE',
  'FRAUD',
  'FINANCE',
  'AUDITOR',
  'ACCESS_ADMIN',
];

interface CircuitRow {
  circuit: Circuit;
  stopped: boolean;
  reason: string | null;
  changed_by: string | null;
  changed_by_name: string | null;
  changed_at: Date;
  pending_request_id: string | null;
}

/** The PostgreSQL error raised when a new debit starts on a stopped circuit (migration 0023). */
export function stoppedCircuit(err: unknown): Circuit | undefined {
  for (let e = err as { code?: unknown; message?: unknown; cause?: unknown } | undefined; e;) {
    if (e.code === 'AP021' && typeof e.message === 'string') {
      const circuit = /CIRCUIT_STOPPED: ([A-Z_]+)/.exec(e.message)?.[1];
      return (CIRCUITS as readonly string[]).includes(circuit ?? '')
        ? (circuit as Circuit)
        : undefined;
    }
    e = e.cause as typeof e;
  }
  return undefined;
}

/**
 * Emergency stop per circuit (spec ch. 22, ADR-0024). Stopping suspends the new debits of one
 * circuit; consultation, orders already engaged and claims continue. The database refuses the new
 * debits itself; this service only records who stopped what and why.
 */
@Injectable()
export class CircuitsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly audit: AuditService,
  ) {}

  async list(userId: string) {
    const roles = await this.roles(this.pool, userId);
    if (!roles.some((r) => READERS.includes(r))) {
      throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    }
    const { rows } = await this.pool.query<CircuitRow>(
      `SELECT c.circuit, c.stopped, c.reason, c.changed_by, m.display_name AS changed_by_name,
              c.changed_at,
              (SELECT r.id FROM app.ops_requests r
                WHERE r.kind = 'CIRCUIT_REOPEN' AND r.status = 'PENDING'
                  AND r.payload ->> 'circuit' = c.circuit AND r.expires_at > now()) AS pending_request_id
         FROM app.circuits c LEFT JOIN app.staff_members m ON m.user_id = c.changed_by
        ORDER BY array_position($1::text[], c.circuit)`,
      [CIRCUITS],
    );
    return {
      circuits: rows.map((c) => this.view(c)),
      can_stop: roles.some((r) => CIRCUIT_STOPPERS.includes(r)),
      can_request_reopen: roles.includes('FINANCE'),
      simulation: true,
    };
  }

  async history(userId: string, circuit: Circuit) {
    const roles = await this.roles(this.pool, userId);
    if (!roles.some((r) => READERS.includes(r))) {
      throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    }
    const { rows } = await this.pool.query<{
      action: 'STOP' | 'REOPEN';
      reason: string;
      staff_user_id: string;
      display_name: string;
      request_id: string | null;
      at: Date;
    }>(
      `SELECT e.action, e.reason, e.staff_user_id, m.display_name, e.request_id, e.at
         FROM app.circuit_events e JOIN app.staff_members m ON m.user_id = e.staff_user_id
        WHERE e.circuit = $1 ORDER BY e.at DESC LIMIT 100`,
      [circuit],
    );
    return {
      circuit,
      events: rows.map((e) => ({
        action: e.action,
        reason: e.reason,
        by: { staff_user_id: e.staff_user_id, display_name: e.display_name },
        request_id: e.request_id,
        at: e.at.toISOString(),
      })),
    };
  }

  /** One authorized person stops a circuit, at once. */
  async stop(userId: string, circuit: Circuit, reason: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      const roles = await this.roles(db, userId);
      if (!roles.some((r) => CIRCUIT_STOPPERS.includes(r))) {
        throw new ApiError('PERMISSION_DENIED', 'Permission denied');
      }
      const current = await this.lock(db, circuit);
      if (current.stopped) {
        throw new ApiError('CONFLICT', 'This circuit is already stopped', {
          reason: 'CIRCUIT_STOPPED',
        });
      }
      await db.query(
        `UPDATE app.circuits SET stopped = true, reason = $2, changed_by = $3, reopen_request_id = NULL
          WHERE circuit = $1`,
        [circuit, reason, userId],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'CIRCUIT_STOPPED',
          objectType: 'circuit',
          objectId: circuit,
          correlationId,
        },
        db,
      );
      return this.one(db, circuit);
    });
  }

  /** Checks a CIRCUIT_REOPEN request before it is prepared: the circuit must be stopped. */
  async prepareReopen(db: Queryable, circuit: Circuit) {
    const current = await this.lock(db, circuit);
    if (!current.stopped) {
      throw new ApiError('CONFLICT', 'This circuit is open', { reason: 'CIRCUIT_OPEN' });
    }
    return { payload: { circuit, stopped_at: current.changed_at.toISOString() } };
  }

  /** The effect of an approved CIRCUIT_REOPEN request, in the approval's transaction. */
  async applyReopen(
    db: Queryable,
    r: { id: string; payload: Record<string, unknown>; reason: string; decided_by: string | null },
  ) {
    const circuit = r.payload['circuit'] as Circuit;
    const current = await this.lock(db, circuit);
    if (!current.stopped) {
      throw new ApiError('CONFLICT', 'This circuit is open', { reason: 'CIRCUIT_OPEN' });
    }
    await db.query(
      `UPDATE app.circuits SET stopped = false, reason = $2, changed_by = $3, reopen_request_id = $4
        WHERE circuit = $1`,
      [circuit, r.reason, r.decided_by, r.id],
    );
    return { circuit, stopped: false };
  }

  private async lock(db: Queryable, circuit: Circuit) {
    const { rows } = await db.query<{ stopped: boolean; changed_at: Date }>(
      'SELECT stopped, changed_at FROM app.circuits WHERE circuit = $1 FOR UPDATE',
      [circuit],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }

  private async one(db: Queryable, circuit: Circuit) {
    const { rows } = await db.query<CircuitRow>(
      `SELECT c.circuit, c.stopped, c.reason, c.changed_by, m.display_name AS changed_by_name,
              c.changed_at, NULL::uuid AS pending_request_id
         FROM app.circuits c LEFT JOIN app.staff_members m ON m.user_id = c.changed_by
        WHERE c.circuit = $1`,
      [circuit],
    );
    return this.view(rows[0]!);
  }

  private view(c: CircuitRow) {
    return {
      circuit: c.circuit,
      stopped: c.stopped,
      reason: c.reason,
      changed_by: c.changed_by
        ? { staff_user_id: c.changed_by, display_name: c.changed_by_name ?? '' }
        : null,
      changed_at: c.changed_at.toISOString(),
      pending_reopen_request_id: c.pending_request_id,
    };
  }

  private async roles(db: Queryable, userId: string): Promise<StaffRole[]> {
    const { rows } = await db.query<{ role: StaffRole }>(
      `SELECT g.role FROM app.staff_role_grants g
         JOIN app.staff_members m ON m.user_id = g.staff_user_id
        WHERE g.staff_user_id = $1 AND g.revoked_at IS NULL AND m.status = 'ACTIVE'`,
      [userId],
    );
    return rows.map((r) => r.role);
  }
}

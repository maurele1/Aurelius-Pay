import { randomInt } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { stableStringify } from '../common/stable-json.js';
import type { AppConfig } from '../config.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { businessDate } from '../payments/authorization.service.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { AGENTS_POLICY } from './agents.policy.js';
import { AgentsService } from './agents.service.js';
import { verifySettlement } from './simulated-bank.js';

type LiquidityStatus = 'AWAITING_APPROVAL' | 'AWAITING_SETTLEMENT' | 'SETTLED' | 'CANCELLED';

interface LiquidityRow {
  id: string;
  organization_id: string;
  location_id: string | null;
  kind: 'ELECTRONIC';
  currency: string;
  amount_minor: string;
  transfer_reference: string;
  requested_by: string;
  requires_second_approver: boolean;
  status: LiquidityStatus;
  approved_by: string | null;
  approved_at: Date | null;
  settlement_reference: string | null;
  settlement_simulation: boolean | null;
  journal_transaction_id: string | null;
  settled_at: Date | null;
  created_at: Date;
}

export interface SettlementNotice {
  settlement_reference: string;
  transfer_reference: string;
  currency: string;
  amount_minor: string;
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const newTransferReference = () =>
  `LQ-${Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')}`;

/**
 * Liquidity requests (spec ch. 11 "Liquidité et supervision", ch. 17 LiquidityRequest; TC-C06).
 * An agent buys electronic float by bank transfer. The request alone credits nothing: the float is
 * credited only when the (SIMULATED) bank's signed settlement notice quotes the request's transfer
 * reference with the exact amount, and, above a threshold, after a second person approved it.
 * The posting debits the protected bank account and credits the agent float.
 */
@Injectable()
export class LiquidityService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly agents: AgentsService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  async create(
    userId: string,
    input: { orgId: string; pointId?: string | undefined; amountMinor: bigint },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const { m, profile } = await this.agents.requireMember(
        userId,
        input.orgId,
        'liquidity.request',
        db,
      );
      this.agents.requireServing(m, profile);
      if (input.pointId) await this.agents.point(db, m, input.pointId);
      const currency = (
        await db.query<{ currency: string }>(
          'SELECT currency FROM ledger.ledger_accounts WHERE id = $1',
          [profile.float_ledger_account_id],
        )
      ).rows[0]!.currency;
      const threshold = AGENTS_POLICY.liquiditySecondApproverAboveMinor[currency];
      if (threshold === undefined) {
        throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
          component: 'LIQUIDITY_APPROVAL',
        });
      }
      const second = input.amountMinor > threshold;
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO app.liquidity_requests (organization_id, location_id, kind, currency,
           amount_minor, transfer_reference, requested_by, requires_second_approver, status)
         VALUES ($1, $2, 'ELECTRONIC', $3, $4, $5, $6, $7, $8) RETURNING id`,
        [
          input.orgId,
          input.pointId ?? null,
          currency,
          input.amountMinor.toString(),
          newTransferReference(),
          userId,
          second,
          second ? 'AWAITING_APPROVAL' : 'AWAITING_SETTLEMENT',
        ],
      );
      const id = rows[0]!.id;
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'LIQUIDITY_REQUESTED',
          objectType: 'liquidity_request',
          objectId: id,
          correlationId,
          details: { requires_second_approver: second },
        },
        db,
      );
      return (await this.view(db, id, userId))!;
    });
  }

  async approve(userId: string, requestId: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      const r = await this.row(db, requestId, true);
      if (!r) throw new ApiError('NOT_FOUND', 'Not found');
      await this.agents.requireMember(userId, r.organization_id, 'liquidity.approve', db);
      if (r.requested_by === userId) {
        throw new ApiError('PERMISSION_DENIED', 'Another member must approve this request', {
          reason: 'SECOND_APPROVER_REQUIRED',
        });
      }
      if (r.status !== 'AWAITING_APPROVAL') {
        throw new ApiError('CONFLICT', 'This request is not awaiting approval', {
          status: r.status,
        });
      }
      await db.query(
        `UPDATE app.liquidity_requests
            SET status = 'AWAITING_SETTLEMENT', approved_by = $2, approved_at = now(), updated_at = now()
          WHERE id = $1`,
        [requestId, userId],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'LIQUIDITY_APPROVED',
          objectType: 'liquidity_request',
          objectId: requestId,
          correlationId,
        },
        db,
      );
      return (await this.view(db, requestId, userId))!;
    });
  }

  async get(userId: string, requestId: string) {
    const r = await this.row(this.pool, requestId);
    if (!r) throw new ApiError('NOT_FOUND', 'Not found');
    await this.agents.requireMember(userId, r.organization_id, 'liquidity.request');
    return (await this.view(this.pool, requestId, userId))!;
  }

  /**
   * POST /simulated-bank/settlements (SIMULATION): the simulated bank says a transfer arrived.
   * Every notice is kept; only an exact match of a request awaiting settlement credits the float.
   */
  async settle(
    notice: SettlementNotice,
    signature: string | undefined,
    correlationId: string | null,
  ) {
    const key = this.config.simulatedBankKey;
    if (!key || !signature || !verifySettlement(key, notice, signature)) {
      throw new ApiError('AUTHENTICATION_REQUIRED', 'Invalid settlement signature');
    }
    return inTransaction(this.pool, async (db) => {
      // One notice at a time per bank reference: a resent notice is answered as before.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('settlement:' || $1, 0))", [
        notice.settlement_reference,
      ]);
      const seen = await db.query<{
        outcome: string;
        liquidity_request_id: string | null;
        transfer_reference: string;
        currency: string;
        amount_minor: string;
      }>(
        `SELECT outcome, liquidity_request_id, transfer_reference, currency, amount_minor::text
           FROM app.bank_settlement_notices WHERE settlement_reference = $1`,
        [notice.settlement_reference],
      );
      if (seen.rows[0]) {
        const s = seen.rows[0];
        const same =
          stableStringify({
            transfer_reference: s.transfer_reference,
            currency: s.currency,
            amount_minor: s.amount_minor,
          }) ===
          stableStringify({
            transfer_reference: notice.transfer_reference,
            currency: notice.currency,
            amount_minor: notice.amount_minor,
          });
        if (!same) throw new ApiError('IDEMPOTENCY_CONFLICT', 'Another notice has this reference');
        return settlementView(s.outcome, s.liquidity_request_id, true);
      }

      const record = async (outcome: string, requestId: string | null) => {
        await db.query(
          `INSERT INTO app.bank_settlement_notices (settlement_reference, transfer_reference,
             currency, amount_minor, simulation, outcome, liquidity_request_id)
           VALUES ($1, $2, $3, $4, true, $5, $6)`,
          [
            notice.settlement_reference,
            notice.transfer_reference,
            notice.currency,
            notice.amount_minor,
            outcome,
            requestId,
          ],
        );
        await this.audit.record(
          {
            actorUserId: null,
            action: `BANK_SETTLEMENT_${outcome}`,
            objectType: 'bank_settlement',
            objectId: requestId,
            correlationId,
            details: { settlement_reference: notice.settlement_reference, simulation: true },
          },
          db,
        );
        return settlementView(outcome, requestId, false);
      };

      const found = await db.query<{ id: string }>(
        'SELECT id FROM app.liquidity_requests WHERE transfer_reference = $1',
        [notice.transfer_reference],
      );
      const r = found.rows[0] ? await this.row(db, found.rows[0].id, true) : undefined;
      if (!r) return record('UNMATCHED', null);
      // Not approved yet, already settled, another amount or currency: kept, never credited.
      if (
        r.status !== 'AWAITING_SETTLEMENT' ||
        r.amount_minor !== notice.amount_minor ||
        r.currency !== notice.currency
      ) {
        return record('MISMATCH', null);
      }
      const profile = (await this.agents.profile(db, r.organization_id))!;
      const legalEntity = (
        await db.query<{ legal_entity: string }>(
          'SELECT legal_entity FROM ledger.ledger_accounts WHERE id = $1',
          [profile.float_ledger_account_id],
        )
      ).rows[0]!.legal_entity;
      const bank = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: r.currency,
          family: 'PROTECTED_BANK_ASSET',
          code: 'PROTECTED_BANK_ASSET:SIMULATED_BANK',
        },
        db,
      );
      const amount = BigInt(r.amount_minor);
      const posted = await this.ledger.post(
        {
          reference: `liquidity:${r.id}`,
          legalEntity,
          currency: r.currency,
          businessDate: await businessDate(db),
          originOrderRef: r.id,
          lines: [
            { accountId: bank, side: 'DEBIT', amountMinor: amount, businessRef: 'BANK_SETTLEMENT' },
            {
              accountId: profile.float_ledger_account_id,
              side: 'CREDIT',
              amountMinor: amount,
              businessRef: 'AGENT_FLOAT',
            },
          ],
        },
        db,
      );
      await db.query(
        `UPDATE app.liquidity_requests
            SET status = 'SETTLED', settlement_reference = $2, settlement_simulation = true,
                journal_transaction_id = $3, settled_at = now(), updated_at = now()
          WHERE id = $1`,
        [r.id, notice.settlement_reference, posted.transactionId],
      );
      return record('CREDITED', r.id);
    });
  }

  private async row(db: Queryable, id: string, lock = false): Promise<LiquidityRow | undefined> {
    const { rows } = await db.query<LiquidityRow>(
      `SELECT * FROM app.liquidity_requests WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
    return rows[0];
  }

  private async view(db: Queryable, id: string, userId: string) {
    const r = await this.row(db, id);
    if (!r) return undefined;
    return {
      liquidity_request_id: r.id,
      organization_id: r.organization_id,
      agent_point_id: r.location_id,
      kind: r.kind,
      currency: r.currency,
      amount_minor: r.amount_minor,
      status: r.status,
      requires_second_approver: r.requires_second_approver,
      requested_by_me: r.requested_by === userId,
      approved_by_me: r.approved_by === userId,
      // What the agent writes on its bank transfer. Nothing is credited before the bank confirms.
      bank_transfer: {
        transfer_reference: r.transfer_reference,
        beneficiary: `${this.config.brandName} (SIMULATION)`,
        simulation: true,
      },
      credited: r.status === 'SETTLED',
      settled_at: r.settled_at?.toISOString() ?? null,
      created_at: r.created_at.toISOString(),
      simulation: true,
    };
  }
}

function settlementView(outcome: string, requestId: string | null, replayed: boolean) {
  return { outcome, liquidity_request_id: requestId, replayed, simulation: true };
}

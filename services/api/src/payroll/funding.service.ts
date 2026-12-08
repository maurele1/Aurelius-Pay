import { randomInt } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { verifySettlement } from '../agents/simulated-bank.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { stableStringify } from '../common/stable-json.js';
import type { AppConfig } from '../config.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { OrganizationsService } from '../organizations/organizations.service.js';
import { businessDate } from '../payments/authorization.service.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';

export interface SettlementNotice {
  settlement_reference: string;
  transfer_reference: string;
  currency: string;
  amount_minor: string;
}

interface FundingRow {
  id: string;
  organization_id: string;
  payment_account_id: string;
  currency: string;
  amount_minor: string;
  transfer_reference: string;
  requested_by: string;
  status: 'AWAITING_SETTLEMENT' | 'SETTLED';
  settled_at: Date | null;
  created_at: Date;
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const newTransferReference = () =>
  `FD-${Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')}`;

/** Transfer references of employer funding; any other reference is a liquidity request. */
export const isFundingReference = (reference: string) => reference.startsWith('FD-');

/**
 * Employer funding (spec ch. 8 "L'employeur alimente son compte par un circuit bancaire validé";
 * Marc's decision 3 of the Phase 7 plan). The employer announces a bank transfer; that credits
 * nothing. Only the (SIMULATED) bank's signed settlement notice, quoting the transfer reference
 * with the exact amount and currency, credits the organization's account, once. The posting debits
 * the protected bank account and credits the organization's account.
 */
@Injectable()
export class FundingService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly orgs: OrganizationsService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  async create(
    userId: string,
    orgId: string,
    input: { amountMinor: bigint },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const m = await this.orgs.require(userId, orgId, 'funding.request', db);
      this.orgs.requireActive(m);
      const account = (
        await db.query<{ id: string; currency: string; status: string }>(
          'SELECT id, currency, status FROM app.payment_accounts WHERE organization_id = $1',
          [orgId],
        )
      ).rows[0];
      if (account?.status !== 'ACTIVE') {
        throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot receive funds');
      }
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO app.funding_requests (organization_id, payment_account_id, currency,
           amount_minor, transfer_reference, requested_by, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'AWAITING_SETTLEMENT') RETURNING id`,
        [
          orgId,
          account.id,
          account.currency,
          input.amountMinor.toString(),
          newTransferReference(),
          userId,
        ],
      );
      const id = rows[0]!.id;
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'FUNDING_REQUESTED',
          objectType: 'funding_request',
          objectId: id,
          correlationId,
        },
        db,
      );
      return view((await this.row(db, id))!, this.config.brandName);
    });
  }

  async get(userId: string, requestId: string) {
    const r = await this.row(this.pool, requestId);
    if (!r) throw new ApiError('NOT_FOUND', 'Not found');
    await this.orgs.require(userId, r.organization_id, 'funding.request');
    return view(r, this.config.brandName);
  }

  async list(userId: string, orgId: string, limit: number) {
    await this.orgs.require(userId, orgId, 'funding.request');
    const { rows } = await this.pool.query<FundingRow>(
      `SELECT * FROM app.funding_requests WHERE organization_id = $1
        ORDER BY created_at DESC, id DESC LIMIT $2`,
      [orgId, limit],
    );
    return { funding_requests: rows.map((r) => view(r, this.config.brandName)) };
  }

  /**
   * SIMULATION: a settlement notice quoting a funding reference (FD-…). Every notice is kept; only
   * an exact match of a request awaiting settlement credits the organization.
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
      // Same lock as the liquidity settlements: one notice at a time per bank reference.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('settlement:' || $1, 0))", [
        notice.settlement_reference,
      ]);
      const seen = await db.query<{
        outcome: string;
        funding_request_id: string | null;
        transfer_reference: string;
        currency: string;
        amount_minor: string;
      }>(
        `SELECT outcome, funding_request_id, transfer_reference, currency, amount_minor::text
           FROM app.bank_settlement_notices WHERE settlement_reference = $1`,
        [notice.settlement_reference],
      );
      if (seen.rows[0]) {
        const s = seen.rows[0];
        const same =
          stableStringify([s.transfer_reference, s.currency, s.amount_minor]) ===
          stableStringify([notice.transfer_reference, notice.currency, notice.amount_minor]);
        if (!same) throw new ApiError('IDEMPOTENCY_CONFLICT', 'Another notice has this reference');
        return settlementView(s.outcome, s.funding_request_id, true);
      }

      const record = async (outcome: string, requestId: string | null) => {
        await db.query(
          `INSERT INTO app.bank_settlement_notices (settlement_reference, transfer_reference,
             currency, amount_minor, simulation, outcome, funding_request_id)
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

      const found = await db.query<FundingRow>(
        'SELECT * FROM app.funding_requests WHERE transfer_reference = $1 FOR UPDATE',
        [notice.transfer_reference],
      );
      const r = found.rows[0];
      if (!r) return record('UNMATCHED', null);
      if (
        r.status !== 'AWAITING_SETTLEMENT' ||
        r.amount_minor !== notice.amount_minor ||
        r.currency !== notice.currency
      ) {
        return record('MISMATCH', null);
      }
      const account = (
        await db.query<{ ledger_account_id: string; legal_entity: string }>(
          'SELECT ledger_account_id, legal_entity FROM app.payment_accounts WHERE id = $1',
          [r.payment_account_id],
        )
      ).rows[0]!;
      const bank = await this.ledger.systemAccount(
        {
          legalEntity: account.legal_entity,
          currency: r.currency,
          family: 'PROTECTED_BANK_ASSET',
          code: 'PROTECTED_BANK_ASSET:SIMULATED_BANK',
        },
        db,
      );
      const amount = BigInt(r.amount_minor);
      const posted = await this.ledger.post(
        {
          reference: `funding:${r.id}`,
          legalEntity: account.legal_entity,
          currency: r.currency,
          businessDate: await businessDate(db),
          originOrderRef: r.id,
          lines: [
            { accountId: bank, side: 'DEBIT', amountMinor: amount, businessRef: 'BANK_SETTLEMENT' },
            {
              accountId: account.ledger_account_id,
              side: 'CREDIT',
              amountMinor: amount,
              businessRef: 'EMPLOYER_FUNDING',
            },
          ],
        },
        db,
      );
      await db.query(
        `UPDATE app.funding_requests
            SET status = 'SETTLED', settlement_reference = $2, settlement_simulation = true,
                journal_transaction_id = $3, settled_at = now(), updated_at = now()
          WHERE id = $1`,
        [r.id, notice.settlement_reference, posted.transactionId],
      );
      return record('CREDITED', r.id);
    });
  }

  private async row(db: Queryable, id: string): Promise<FundingRow | undefined> {
    return (await db.query<FundingRow>('SELECT * FROM app.funding_requests WHERE id = $1', [id]))
      .rows[0];
  }
}

function view(r: FundingRow, brandName: string) {
  return {
    funding_request_id: r.id,
    organization_id: r.organization_id,
    currency: r.currency,
    amount_minor: r.amount_minor,
    status: r.status,
    // What the employer writes on its bank transfer. Announced is not available (spec ch. 8).
    bank_transfer: {
      transfer_reference: r.transfer_reference,
      beneficiary: `${brandName} (SIMULATION)`,
      simulation: true,
    },
    credited: r.status === 'SETTLED',
    settled_at: r.settled_at?.toISOString() ?? null,
    created_at: r.created_at.toISOString(),
    simulation: true,
  };
}

function settlementView(outcome: string, requestId: string | null, replayed: boolean) {
  return { outcome, funding_request_id: requestId, replayed, simulation: true };
}

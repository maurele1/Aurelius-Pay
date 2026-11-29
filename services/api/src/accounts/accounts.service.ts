import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { isUniqueViolation } from '../common/db.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { PG_POOL } from '../tokens.js';
import { formatAccountNumber, generateAccountNumber } from './account-number.js';

export type AccountStatus =
  | 'DRAFT'
  | 'VERIFICATION_PENDING'
  | 'ACTIVE'
  | 'RESTRICTED'
  | 'SUSPENDED'
  | 'CLOSURE_REQUESTED'
  | 'CLOSED';

interface AccountRow {
  id: string;
  user_id: string | null;
  organization_id: string | null;
  account_number: string | null;
  legal_entity: string;
  country: string;
  currency: string;
  status: AccountStatus;
  kyc_status: string;
  ledger_account_id: string | null;
  activated_at: Date | null;
  created_at: Date;
}

export interface AccountView {
  id: string;
  account_number: string | null;
  account_number_display: string | null;
  country: string;
  currency: string;
  status: AccountStatus;
  kyc_status: string;
  /** DEC-07 open: no limit is configured, and none is invented. */
  limits: { status: 'NOT_CONFIGURED' };
  activated_at: string | null;
  created_at: string;
}

const MAX_NUMBER_ATTEMPTS = 5;

@Injectable()
export class AccountsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  async listForUser(userId: string): Promise<AccountView[]> {
    const { rows } = await this.pool.query<AccountRow>(
      'SELECT * FROM app.payment_accounts WHERE user_id = $1 ORDER BY created_at',
      [userId],
    );
    return rows.map(toView);
  }

  /** Per-object check: another holder's account is reported exactly like a missing one. */
  async getForUser(userId: string, accountId: string): Promise<AccountView> {
    return toView(await this.findOwned(userId, accountId));
  }

  async balanceForUser(userId: string, accountId: string) {
    return this.balanceOf(await this.findOwned(userId, accountId));
  }

  /** Balance of an account whose access the caller already checked (e.g. an organization role). */
  async balanceOfAccount(accountId: string) {
    const { rows } = await this.pool.query<AccountRow>(
      'SELECT * FROM app.payment_accounts WHERE id = $1',
      [accountId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return this.balanceOf(rows[0]);
  }

  private async balanceOf(account: AccountRow) {
    if (!account.ledger_account_id) {
      throw new ApiError('IDENTITY_REQUIRED', 'The account is not active yet');
    }
    const b = await this.ledger.getBalance(account.ledger_account_id);
    return {
      account_id: account.id,
      currency: b.currency,
      posted_minor: b.postedMinor.toString(),
      held_minor: b.heldMinor.toString(),
      available_minor: b.availableMinor.toString(),
    };
  }

  /**
   * Activates the account once every condition of spec ch. 5 is met: identity verified, PIN
   * created (a passkey exists by construction). Assigns the public number and opens the wallet in
   * the ledger, all in the caller's transaction. No-op if a condition is missing.
   */
  async tryActivate(db: Queryable, userId: string, correlationId: string | null): Promise<boolean> {
    const { rows } = await db.query<AccountRow & { has_pin: boolean }>(
      `SELECT pa.*, EXISTS (SELECT 1 FROM app.pin_verifiers p WHERE p.user_id = pa.user_id) AS has_pin
         FROM app.payment_accounts pa
        WHERE pa.user_id = $1 AND pa.status = 'VERIFICATION_PENDING'
        FOR UPDATE OF pa`,
      [userId],
    );
    const account = rows[0];
    if (!account || account.kyc_status !== 'VERIFIED' || !account.has_pin) return false;

    const number = await this.assignNumber(db, account.id, account.country);
    const ledgerAccountId = await this.ledger.openAccount(
      {
        legalEntity: account.legal_entity,
        currency: account.currency,
        family: 'CUSTOMER_LIABILITY',
        code: `WALLET:${account.id}`,
        ownerRef: account.id,
      },
      db,
    );
    await db.query(
      `UPDATE app.payment_accounts
          SET status = 'ACTIVE', account_number = $2, ledger_account_id = $3, activated_at = now()
        WHERE id = $1`,
      [account.id, number, ledgerAccountId],
    );
    await db.query(
      `INSERT INTO app.account_status_history (payment_account_id, from_status, to_status, reason, actor_user_id)
       VALUES ($1, 'VERIFICATION_PENDING', 'ACTIVE', 'Activation after verified identity and PIN', $2)`,
      [account.id, userId],
    );
    await this.audit.record(
      {
        actorUserId: userId,
        action: 'ACCOUNT_ACTIVATED',
        objectType: 'payment_account',
        objectId: account.id,
        correlationId,
      },
      db,
    );
    return true;
  }

  /**
   * Opens the payment account of a verified organization (spec ch. 8): public number and a
   * BUSINESS_LIABILITY wallet, in the caller's transaction. Returns the account id.
   */
  async openBusinessAccount(
    db: Queryable,
    input: {
      organizationId: string;
      country: string;
      currency: string;
      legalEntity: string;
      actorUserId: string;
    },
    correlationId: string | null,
  ): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO app.payment_accounts (organization_id, legal_entity, country, currency, status, kyc_status)
       VALUES ($1, $2, $3, $4, 'VERIFICATION_PENDING', 'VERIFIED') RETURNING id`,
      [input.organizationId, input.legalEntity, input.country, input.currency],
    );
    const accountId = rows[0]!.id;
    const number = await this.assignNumber(db, accountId, input.country);
    const ledgerAccountId = await this.ledger.openAccount(
      {
        legalEntity: input.legalEntity,
        currency: input.currency,
        family: 'BUSINESS_LIABILITY',
        code: `WALLET:${accountId}`,
        ownerRef: accountId,
      },
      db,
    );
    await db.query(
      `UPDATE app.payment_accounts
          SET status = 'ACTIVE', account_number = $2, ledger_account_id = $3, activated_at = now()
        WHERE id = $1`,
      [accountId, number, ledgerAccountId],
    );
    await db.query(
      `INSERT INTO app.account_status_history (payment_account_id, from_status, to_status, reason, actor_user_id)
       VALUES ($1, 'VERIFICATION_PENDING', 'ACTIVE', 'Activation after verified organization', $2)`,
      [accountId, input.actorUserId],
    );
    await this.audit.record(
      {
        actorUserId: input.actorUserId,
        action: 'ACCOUNT_ACTIVATED',
        objectType: 'payment_account',
        objectId: accountId,
        correlationId,
        details: { holder: 'ORGANIZATION' },
      },
      db,
    );
    return accountId;
  }

  /** Unique random number with retry on collision; recorded forever in app.account_numbers. */
  private async assignNumber(db: Queryable, accountId: string, country: string): Promise<string> {
    for (let attempt = 1; attempt <= MAX_NUMBER_ATTEMPTS; attempt++) {
      const number = generateAccountNumber(country);
      await db.query('SAVEPOINT assign_number');
      try {
        await db.query(
          'INSERT INTO app.account_numbers (account_number, payment_account_id) VALUES ($1, $2)',
          [number, accountId],
        );
        await db.query('RELEASE SAVEPOINT assign_number');
        return number;
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT assign_number');
        if (!isUniqueViolation(err, 'account_numbers_pkey')) throw err;
      }
    }
    throw new ApiError('INTERNAL_ERROR', 'Could not assign an account number');
  }

  private async findOwned(userId: string, accountId: string): Promise<AccountRow> {
    const { rows } = await this.pool.query<AccountRow>(
      'SELECT * FROM app.payment_accounts WHERE id = $1 AND user_id = $2',
      [accountId, userId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }
}

function toView(r: AccountRow): AccountView {
  return {
    id: r.id,
    account_number: r.account_number,
    account_number_display: r.account_number ? formatAccountNumber(r.account_number) : null,
    country: r.country,
    currency: r.currency,
    status: r.status,
    kyc_status: r.kyc_status,
    limits: { status: 'NOT_CONFIGURED' },
    activated_at: r.activated_at?.toISOString() ?? null,
    created_at: r.created_at.toISOString(),
  };
}

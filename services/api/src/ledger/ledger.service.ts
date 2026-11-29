import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { PG_POOL } from '../tokens.js';
import { LedgerError, toLedgerError } from './ledger.errors.js';
import type {
  Balance,
  BalanceDiscrepancy,
  CaptureHoldInput,
  HoldInput,
  HoldResult,
  OpenAccountInput,
  PostInput,
  PostingLine,
  PostResult,
} from './ledger.types.js';

/** Anything that can run a query: the pool, or a client inside a caller's transaction. */
export type Queryable = Pick<pg.ClientBase, 'query'>;

const BUSINESS_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BIGINT = 9_223_372_036_854_775_807n;

/**
 * The only way business modules move money (spec ch. 15, 19). Every rule that protects funds —
 * balance, no negative holder balance, append-only journal, lock order — is enforced by the
 * PostgreSQL functions in database/migrations; this class only validates shapes and maps errors.
 *
 * Each method is one database call, hence one transaction. Pass `db` to join a caller's transaction.
 */
@Injectable()
export class LedgerService {
  constructor(@Inject(PG_POOL) private readonly pool: Queryable) {}

  async openAccount(input: OpenAccountInput, db: Queryable = this.pool): Promise<string> {
    const { rows } = await run(() =>
      db.query<{ id: string }>('SELECT ledger.open_account($1, $2, $3, $4, $5, $6) AS id', [
        input.legalEntity,
        input.currency,
        input.family,
        input.code,
        input.ownerRef ?? null,
        input.allowNegative ?? false,
      ]),
    );
    return rows[0]!.id;
  }

  /**
   * Returns the platform account (fee revenue, tax payable…) with this code, opening it on first
   * use. Must run inside the caller's transaction: a concurrent first use is resolved by the unique
   * constraint and a savepoint.
   */
  async systemAccount(input: OpenAccountInput, db: Queryable): Promise<string> {
    const find = () =>
      db.query<{ id: string }>(
        `SELECT id FROM ledger.ledger_accounts
          WHERE legal_entity = $1 AND currency = $2 AND code = $3 AND family = $4`,
        [input.legalEntity, input.currency, input.code, input.family],
      );
    const existing = await find();
    if (existing.rows[0]) return existing.rows[0].id;
    await db.query('SAVEPOINT ledger_system_account');
    try {
      const id = await this.openAccount(input, db);
      await db.query('RELEASE SAVEPOINT ledger_system_account');
      return id;
    } catch (err) {
      await db.query('ROLLBACK TO SAVEPOINT ledger_system_account');
      const raced = await find();
      if (raced.rows[0]) return raced.rows[0].id;
      throw err;
    }
  }

  async post(input: PostInput, db: Queryable = this.pool): Promise<PostResult> {
    assertBusinessDate(input.businessDate);
    const { rows } = await run(() =>
      db.query<{ transaction_id: string; replayed: boolean }>(
        'SELECT * FROM ledger.post_transaction($1, $2, $3, $4, $5, $6, $7, $8)',
        [
          input.reference,
          input.legalEntity,
          input.currency,
          input.businessDate,
          input.originOrderRef ?? null,
          serializeLines(input.lines),
          input.corrects?.transactionId ?? null,
          input.corrects?.reason ?? null,
        ],
      ),
    );
    return { transactionId: rows[0]!.transaction_id, replayed: rows[0]!.replayed };
  }

  async hold(input: HoldInput, db: Queryable = this.pool): Promise<HoldResult> {
    assertAmount(input.amountMinor);
    const { rows } = await run(() =>
      db.query<{ hold_id: string; replayed: boolean }>(
        'SELECT * FROM ledger.create_hold($1, $2, $3, $4, $5, $6)',
        [
          input.reference,
          input.accountId,
          input.amountMinor.toString(),
          input.orderRef,
          input.reason,
          input.expiresAt ?? null,
        ],
      ),
    );
    return { holdId: rows[0]!.hold_id, replayed: rows[0]!.replayed };
  }

  async releaseHold(holdId: string, db: Queryable = this.pool): Promise<void> {
    await run(() => db.query('SELECT ledger.release_hold($1)', [holdId]));
  }

  async captureHold(input: CaptureHoldInput, db: Queryable = this.pool): Promise<PostResult> {
    assertBusinessDate(input.businessDate);
    const { rows } = await run(() =>
      db.query<{ transaction_id: string; replayed: boolean }>(
        'SELECT * FROM ledger.capture_hold($1, $2, $3, $4)',
        [input.holdId, input.reference, input.businessDate, serializeLines(input.lines)],
      ),
    );
    return { transactionId: rows[0]!.transaction_id, replayed: rows[0]!.replayed };
  }

  async expireHolds(now: Date = new Date(), db: Queryable = this.pool): Promise<number> {
    const { rows } = await run(() =>
      db.query<{ n: number }>('SELECT ledger.expire_holds($1) AS n', [now]),
    );
    return rows[0]!.n;
  }

  async getBalance(accountId: string, db: Queryable = this.pool): Promise<Balance> {
    const { rows } = await run(() =>
      db.query<{ currency: string; posted_minor: string; held_minor: string }>(
        `SELECT a.currency, b.posted_minor, b.held_minor
           FROM ledger.account_balances b JOIN ledger.ledger_accounts a ON a.id = b.account_id
          WHERE b.account_id = $1`,
        [accountId],
      ),
    );
    const row = rows[0];
    if (!row) throw new LedgerError('LEDGER_INVALID_POSTING', `Unknown account ${accountId}`);
    const postedMinor = BigInt(row.posted_minor);
    const heldMinor = BigInt(row.held_minor);
    return {
      accountId,
      currency: row.currency,
      postedMinor,
      heldMinor,
      availableMinor: postedMinor - heldMinor,
    };
  }

  /** Rebuild check: returns every account whose projection differs from its entries or holds. */
  async verifyBalances(db: Queryable = this.pool): Promise<BalanceDiscrepancy[]> {
    const { rows } = await run(() =>
      db.query<{
        account_id: string;
        projected_posted: string;
        computed_posted: string;
        projected_held: string;
        computed_held: string;
      }>('SELECT * FROM ledger.verify_balances()'),
    );
    return rows.map((r) => ({
      accountId: r.account_id,
      projectedPosted: BigInt(r.projected_posted),
      computedPosted: BigInt(r.computed_posted),
      projectedHeld: BigInt(r.projected_held),
      computedHeld: BigInt(r.computed_held),
    }));
  }
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toLedgerError(err);
  }
}

function assertAmount(amount: bigint): void {
  if (typeof amount !== 'bigint' || amount <= 0n || amount > MAX_BIGINT) {
    throw new LedgerError('LEDGER_INVALID_POSTING', 'Amounts must be positive bigint minor units');
  }
}

function assertBusinessDate(date: string): void {
  if (!BUSINESS_DATE.test(date)) {
    throw new LedgerError('LEDGER_INVALID_POSTING', 'businessDate must be YYYY-MM-DD');
  }
}

/** Amounts travel as decimal strings so no precision is ever lost (spec ch. 15). */
function serializeLines(lines: readonly PostingLine[]): string {
  return JSON.stringify(
    lines.map((l) => {
      assertAmount(l.amountMinor);
      return {
        account_id: l.accountId,
        side: l.side,
        amount_minor: l.amountMinor.toString(),
        business_ref: l.businessRef ?? null,
      };
    }),
  );
}

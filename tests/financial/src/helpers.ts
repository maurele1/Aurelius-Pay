import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, expect, inject } from 'vitest';
import { createPool } from '../../../services/api/src/database/database.module.js';
import {
  LedgerError,
  type LedgerErrorCode,
} from '../../../services/api/src/ledger/ledger.errors.js';
import { LedgerService } from '../../../services/api/src/ledger/ledger.service.js';
import type { AccountFamily, PostingLine } from '../../../services/api/src/ledger/ledger.types.js';

export const ENTITY = 'AURELIUS_SIM';
export const XAF = 'XAF';
export const TODAY = '2026-11-29';

/**
 * Sets up, per test file: an app-role pool (exactly what the API uses), an owner pool for direct
 * SQL attacks, and a LedgerService. After every test, the balance projection must match the journal.
 */
export function useLedger(): {
  ledger: LedgerService;
  appPool: pg.Pool;
  ownerPool: pg.Pool;
} {
  const databaseUrl = inject('databaseUrl');
  const appPool = createPool({ databaseUrl, databaseRole: 'aurelius_app' });
  appPool.options.max = 30;
  const ownerPool = new pg.Pool({ connectionString: databaseUrl, max: 5 });
  const ledger = new LedgerService(appPool);

  // Open the connections up front: otherwise connection setup staggers "parallel" calls and hides races.
  beforeAll(async () => {
    const clients = await Promise.all(Array.from({ length: 25 }, () => appPool.connect()));
    for (const c of clients) c.release();
  });

  afterEach(async () => {
    expect(await ledger.verifyBalances()).toEqual([]);
  });
  afterAll(async () => {
    await appPool.end();
    await ownerPool.end();
  });

  return { ledger, appPool, ownerPool };
}

export function ref(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

export async function openAccount(
  ledger: LedgerService,
  family: AccountFamily,
  opts: { currency?: string; allowNegative?: boolean } = {},
): Promise<string> {
  return ledger.openAccount({
    legalEntity: ENTITY,
    currency: opts.currency ?? XAF,
    family,
    code: ref(family),
    ...(opts.allowNegative === undefined ? {} : { allowNegative: opts.allowNegative }),
  });
}

export const debit = (accountId: string, amountMinor: bigint): PostingLine => ({
  accountId,
  side: 'DEBIT',
  amountMinor,
});
export const credit = (accountId: string, amountMinor: bigint): PostingLine => ({
  accountId,
  side: 'CREDIT',
  amountMinor,
});

/** Posts a transaction in XAF for the simulated entity. */
export function post(ledger: LedgerService, lines: PostingLine[], reference = ref('tx')) {
  return ledger.post({ reference, legalEntity: ENTITY, currency: XAF, businessDate: TODAY, lines });
}

/** A bank asset plus a customer wallet funded by a confirmed bank transfer (example D). */
export async function fundedWallet(ledger: LedgerService, amount: bigint) {
  const bank = await openAccount(ledger, 'PROTECTED_BANK_ASSET');
  const wallet = await openAccount(ledger, 'CUSTOMER_LIABILITY');
  if (amount > 0n) await post(ledger, [debit(bank, amount), credit(wallet, amount)]);
  return { bank, wallet };
}

export async function expectLedgerError(
  promise: Promise<unknown>,
  code: LedgerErrorCode,
): Promise<void> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err, `expected ${code}`).toBeInstanceOf(LedgerError);
  expect((err as LedgerError).code).toBe(code);
}

/** Runs SQL as the owner in one explicit transaction and returns the error, if any. */
export async function ownerTx(pool: pg.Pool, statements: string[]): Promise<Error | undefined> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const s of statements) await client.query(s);
    await client.query('COMMIT');
    return undefined;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    return err as Error;
  } finally {
    client.release();
  }
}

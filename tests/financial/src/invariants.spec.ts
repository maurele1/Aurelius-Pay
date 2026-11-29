// Rules enforced by PostgreSQL itself, tested by attacking the tables directly (spec ch. 15, CLAUDE.md).
import { describe, expect, it } from 'vitest';
import {
  ENTITY,
  TODAY,
  XAF,
  credit,
  debit,
  expectLedgerError,
  fundedWallet,
  openAccount,
  ownerTx,
  post,
  useLedger,
} from './helpers.js';

const { ledger, appPool, ownerPool } = useLedger();

function rawTransaction(id: string, lines: Array<[string, 'DEBIT' | 'CREDIT', number]>): string[] {
  return [
    `INSERT INTO ledger.journal_transactions (id, reference, legal_entity, currency, business_date, content_hash)
     VALUES ('${id}', 'raw-${id}', '${ENTITY}', '${XAF}', '${TODAY}', 'raw')`,
    ...lines.map(
      ([account, side, amount], i) =>
        `INSERT INTO ledger.journal_entries (transaction_id, line_no, account_id, currency, legal_entity, side, amount_minor)
         VALUES ('${id}', ${i + 1}, '${account}', '${XAF}', '${ENTITY}', '${side}', ${amount})`,
    ),
  ];
}

describe('balanced transactions', () => {
  it('rejects an unbalanced posting through the service', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 0n);
    await expectLedgerError(
      post(ledger, [debit(bank, 100n), credit(wallet, 99n)]),
      'LEDGER_INVALID_POSTING',
    );
  });

  it('rejects a single-line posting through the service', async () => {
    const { bank } = await fundedWallet(ledger, 0n);
    await expectLedgerError(post(ledger, [debit(bank, 100n)]), 'LEDGER_INVALID_POSTING');
  });

  it.each([0n, -5n])('rejects amount %s', async (amount) => {
    const { bank, wallet } = await fundedWallet(ledger, 0n);
    await expectLedgerError(
      post(ledger, [debit(bank, amount), credit(wallet, amount)]),
      'LEDGER_INVALID_POSTING',
    );
  });

  it('rejects an unbalanced transaction written directly in SQL, at COMMIT', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 0n);
    const err = await ownerTx(
      ownerPool,
      rawTransaction(crypto.randomUUID(), [
        [bank, 'DEBIT', 500],
        [wallet, 'CREDIT', 400],
      ]),
    );
    expect(err?.message).toMatch(/unbalanced/);
  });

  it('rejects a one-line or empty transaction written directly in SQL', async () => {
    const { bank } = await fundedWallet(ledger, 0n);
    expect(
      (await ownerTx(ownerPool, rawTransaction(crypto.randomUUID(), [[bank, 'DEBIT', 500]])))
        ?.message,
    ).toMatch(/at least 2 required/);
    expect((await ownerTx(ownerPool, rawTransaction(crypto.randomUUID(), [])))?.message).toMatch(
      /at least 2 required/,
    );
  });

  it('rejects a line whose currency differs from its account', async () => {
    const bank = await openAccount(ledger, 'PROTECTED_BANK_ASSET');
    const testWallet = await openAccount(ledger, 'CUSTOMER_LIABILITY', { currency: 'XTS' });
    await expectLedgerError(
      post(ledger, [debit(bank, 100n), credit(testWallet, 100n)]),
      'LEDGER_INVALID_POSTING',
    );
    const id = crypto.randomUUID();
    const err = await ownerTx(ownerPool, [
      ...rawTransaction(id, [[bank, 'DEBIT', 100]]),
      `INSERT INTO ledger.journal_entries (transaction_id, line_no, account_id, currency, legal_entity, side, amount_minor)
       VALUES ('${id}', 2, '${testWallet}', 'XAF', '${ENTITY}', 'CREDIT', 100)`,
    ]);
    expect(err?.message).toMatch(/foreign key/);
  });
});

describe('no negative holder balance', () => {
  it('refuses a debit that would take a wallet below zero', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 1_000n);
    await expectLedgerError(
      post(ledger, [debit(wallet, 1_001n), credit(bank, 1_001n)]),
      'INSUFFICIENT_FUNDS',
    );
    expect((await ledger.getBalance(wallet)).postedMinor).toBe(1_000n);
  });

  it('refuses a negative balance even when entries are inserted directly in SQL', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 1_000n);
    const err = await ownerTx(
      ownerPool,
      rawTransaction(crypto.randomUUID(), [
        [wallet, 'DEBIT', 1_001],
        [bank, 'CREDIT', 1_001],
      ]),
    );
    expect(err?.message).toMatch(/balance_not_negative/);
  });

  it.each(['CUSTOMER_LIABILITY', 'BUSINESS_LIABILITY', 'AGENT_LIABILITY', 'GROUP_FUNDS'] as const)(
    'never allows a %s account to be opened with negative balances allowed',
    async (family) => {
      await expectLedgerError(
        openAccount(ledger, family, { allowNegative: true }),
        'LEDGER_INVALID_POSTING',
      );
    },
  );
});

describe('append-only journal', () => {
  it('the application role cannot insert, update, delete or truncate journal rows', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 1_000n);
    const attacks = [
      'UPDATE ledger.journal_entries SET amount_minor = 1',
      'DELETE FROM ledger.journal_entries',
      'UPDATE ledger.journal_transactions SET business_date = now()',
      'DELETE FROM ledger.journal_transactions',
      'TRUNCATE ledger.journal_entries',
      `UPDATE ledger.account_balances SET posted_minor = 999999 WHERE account_id = '${wallet}'`,
      `UPDATE ledger.funds_holds SET status = 'RELEASED'`,
      ...rawTransaction(crypto.randomUUID(), [
        [bank, 'DEBIT', 1],
        [wallet, 'CREDIT', 1],
      ]),
    ];
    for (const sql of attacks) {
      await expect(appPool.query(sql), sql).rejects.toThrow(/permission denied/);
    }
  });

  it('even the schema owner cannot update, delete or truncate journal rows', async () => {
    await fundedWallet(ledger, 1_000n);
    for (const sql of [
      'UPDATE ledger.journal_entries SET amount_minor = amount_minor + 1',
      'DELETE FROM ledger.journal_entries',
      'UPDATE ledger.journal_transactions SET business_date = business_date + 1',
      'DELETE FROM ledger.journal_transactions',
      'TRUNCATE ledger.journal_entries CASCADE',
      'TRUNCATE ledger.journal_transactions CASCADE',
    ]) {
      expect((await ownerTx(ownerPool, [sql]))?.message, sql).toMatch(/LEDGER_IMMUTABLE/);
    }
  });

  it('the application role cannot call internal posting routines', async () => {
    await expect(
      appPool.query(
        "SELECT ledger._post_locked('x', 'AURELIUS_SIM', 'XAF', current_date, null, '[]', null, null, 'h')",
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('corrections', () => {
  it('a correction is a new transaction linked to the original, with a reason', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 0n);
    const original = await post(ledger, [debit(bank, 5_000n), credit(wallet, 5_000n)]);

    const correction = await ledger.post({
      reference: `corr-${original.transactionId}`,
      legalEntity: ENTITY,
      currency: XAF,
      businessDate: TODAY,
      lines: [debit(wallet, 5_000n), credit(bank, 5_000n)],
      corrects: { transactionId: original.transactionId, reason: 'Duplicate bank notification' },
    });

    expect(correction.transactionId).not.toBe(original.transactionId);
    expect((await ledger.getBalance(wallet)).postedMinor).toBe(0n);
    const { rows } = await appPool.query<{ n: string }>(
      'SELECT count(*) AS n FROM ledger.journal_entries WHERE transaction_id = $1',
      [original.transactionId],
    );
    expect(rows[0]!.n).toBe('2'); // the original entries are untouched
  });

  it('a correction must name an existing transaction', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 0n);
    await expectLedgerError(
      ledger.post({
        reference: 'corr-missing',
        legalEntity: ENTITY,
        currency: XAF,
        businessDate: TODAY,
        lines: [debit(bank, 1n), credit(wallet, 1n)],
        corrects: { transactionId: crypto.randomUUID(), reason: 'x' },
      }),
      'LEDGER_INVALID_POSTING',
    );
  });
});

describe('restricted accounts', () => {
  it('a frozen account cannot be debited or credited', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 1_000n);
    await ownerPool.query("UPDATE ledger.ledger_accounts SET status = 'FROZEN' WHERE id = $1", [
      wallet,
    ]);
    await expectLedgerError(
      post(ledger, [debit(wallet, 10n), credit(bank, 10n)]),
      'ACCOUNT_RESTRICTED',
    );
    await expectLedgerError(
      post(ledger, [debit(bank, 10n), credit(wallet, 10n)]),
      'ACCOUNT_RESTRICTED',
    );
  });
});

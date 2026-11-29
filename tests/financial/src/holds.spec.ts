import { describe, expect, it } from 'vitest';
import {
  TODAY,
  credit,
  debit,
  expectLedgerError,
  fundedWallet,
  openAccount,
  post,
  ref,
  useLedger,
} from './helpers.js';

const { ledger } = useLedger();

async function holdOn(wallet: string, amount: bigint, expiresAt?: Date) {
  return ledger.hold({
    reference: ref('hold'),
    accountId: wallet,
    amountMinor: amount,
    orderRef: ref('order'),
    reason: 'PAYMENT_AUTHORIZATION',
    ...(expiresAt ? { expiresAt } : {}),
  });
}

describe('funds holds', () => {
  it('a hold reduces available but not posted', async () => {
    const { wallet } = await fundedWallet(ledger, 10_000n);
    await holdOn(wallet, 3_000n);
    expect(await ledger.getBalance(wallet)).toMatchObject({
      postedMinor: 10_000n,
      heldMinor: 3_000n,
      availableMinor: 7_000n,
    });
  });

  it('a hold cannot exceed available, and held money cannot be debited by another posting', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 10_000n);
    await holdOn(wallet, 8_000n);
    await expectLedgerError(holdOn(wallet, 2_001n), 'INSUFFICIENT_FUNDS');
    await expectLedgerError(
      post(ledger, [debit(wallet, 2_001n), credit(bank, 2_001n)]),
      'INSUFFICIENT_FUNDS',
    );
    await post(ledger, [debit(wallet, 2_000n), credit(bank, 2_000n)]);
    expect((await ledger.getBalance(wallet)).availableMinor).toBe(0n);
  });

  it('release returns the amount to available and is idempotent', async () => {
    const { wallet } = await fundedWallet(ledger, 10_000n);
    const { holdId } = await holdOn(wallet, 4_000n);
    await ledger.releaseHold(holdId);
    await ledger.releaseHold(holdId);
    expect((await ledger.getBalance(wallet)).availableMinor).toBe(10_000n);
  });

  it('capture posts the payment and consumes the hold without reducing available twice', async () => {
    const { wallet } = await fundedWallet(ledger, 10_000n);
    const payee = await openAccount(ledger, 'CUSTOMER_LIABILITY');
    const { holdId } = await holdOn(wallet, 8_000n);

    await ledger.captureHold({
      holdId,
      reference: ref('capture'),
      businessDate: TODAY,
      lines: [debit(wallet, 8_000n), credit(payee, 8_000n)],
    });

    expect(await ledger.getBalance(wallet)).toMatchObject({
      postedMinor: 2_000n,
      heldMinor: 0n,
      availableMinor: 2_000n,
    });
    expect((await ledger.getBalance(payee)).postedMinor).toBe(8_000n);
  });

  it('capture replay with the same reference returns the same transaction', async () => {
    const { wallet } = await fundedWallet(ledger, 10_000n);
    const payee = await openAccount(ledger, 'CUSTOMER_LIABILITY');
    const { holdId } = await holdOn(wallet, 8_000n);
    const input = {
      holdId,
      reference: ref('capture'),
      businessDate: TODAY,
      lines: [debit(wallet, 8_000n), credit(payee, 8_000n)],
    };
    const first = await ledger.captureHold(input);
    expect(await ledger.captureHold(input)).toEqual({
      transactionId: first.transactionId,
      replayed: true,
    });
    expect((await ledger.getBalance(payee)).postedMinor).toBe(8_000n);
  });

  it('capture must debit the held account by exactly the held amount', async () => {
    const { wallet } = await fundedWallet(ledger, 10_000n);
    const payee = await openAccount(ledger, 'CUSTOMER_LIABILITY');
    const { holdId } = await holdOn(wallet, 8_000n);
    await expectLedgerError(
      ledger.captureHold({
        holdId,
        reference: ref('capture'),
        businessDate: TODAY,
        lines: [debit(wallet, 9_000n), credit(payee, 9_000n)],
      }),
      'LEDGER_INVALID_POSTING',
    );
    expect((await ledger.getBalance(wallet)).heldMinor).toBe(8_000n);
  });

  it('a released hold cannot be captured, and a captured hold cannot be released', async () => {
    const { wallet } = await fundedWallet(ledger, 10_000n);
    const payee = await openAccount(ledger, 'CUSTOMER_LIABILITY');
    const released = await holdOn(wallet, 1_000n);
    await ledger.releaseHold(released.holdId);
    await expectLedgerError(
      ledger.captureHold({
        holdId: released.holdId,
        reference: ref('capture'),
        businessDate: TODAY,
        lines: [debit(wallet, 1_000n), credit(payee, 1_000n)],
      }),
      'HOLD_NOT_ACTIVE',
    );

    const captured = await holdOn(wallet, 1_000n);
    await ledger.captureHold({
      holdId: captured.holdId,
      reference: ref('capture'),
      businessDate: TODAY,
      lines: [debit(wallet, 1_000n), credit(payee, 1_000n)],
    });
    await expectLedgerError(ledger.releaseHold(captured.holdId), 'HOLD_NOT_ACTIVE');
  });

  it('expired holds are released and can no longer be captured', async () => {
    const { wallet } = await fundedWallet(ledger, 10_000n);
    const payee = await openAccount(ledger, 'CUSTOMER_LIABILITY');
    const { holdId } = await holdOn(wallet, 5_000n, new Date(Date.now() - 1_000));

    await expectLedgerError(
      ledger.captureHold({
        holdId,
        reference: ref('capture'),
        businessDate: TODAY,
        lines: [debit(wallet, 5_000n), credit(payee, 5_000n)],
      }),
      'HOLD_NOT_ACTIVE',
    );
    expect(await ledger.expireHolds()).toBeGreaterThanOrEqual(1);
    expect((await ledger.getBalance(wallet)).availableMinor).toBe(10_000n);
  });
});

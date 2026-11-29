import { describe, expect, it } from 'vitest';
import { credit, debit, expectLedgerError, fundedWallet, post, ref, useLedger } from './helpers.js';

const { ledger } = useLedger();

describe('ledger idempotency', () => {
  it('same reference and same content returns the original transaction without reposting', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 0n);
    const reference = ref('deposit');
    const a = await post(ledger, [debit(bank, 700n), credit(wallet, 700n)], reference);
    const b = await post(ledger, [debit(bank, 700n), credit(wallet, 700n)], reference);
    expect(b).toEqual({ transactionId: a.transactionId, replayed: true });
    expect((await ledger.getBalance(wallet)).postedMinor).toBe(700n);
  });

  it('same reference with a different amount is IDEMPOTENCY_CONFLICT', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 0n);
    const reference = ref('deposit');
    await post(ledger, [debit(bank, 700n), credit(wallet, 700n)], reference);
    await expectLedgerError(
      post(ledger, [debit(bank, 701n), credit(wallet, 701n)], reference),
      'IDEMPOTENCY_CONFLICT',
    );
    expect((await ledger.getBalance(wallet)).postedMinor).toBe(700n);
  });

  it('20 concurrent posts with the same reference produce exactly one transaction', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 0n);
    const reference = ref('deposit');
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        post(ledger, [debit(bank, 300n), credit(wallet, 300n)], reference),
      ),
    );
    expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect((await ledger.getBalance(wallet)).postedMinor).toBe(300n);
  });

  it('same hold reference with a different amount is IDEMPOTENCY_CONFLICT', async () => {
    const { wallet } = await fundedWallet(ledger, 10_000n);
    const reference = ref('hold');
    const first = await ledger.hold({
      reference,
      accountId: wallet,
      amountMinor: 500n,
      orderRef: 'o1',
      reason: 'r',
    });
    const again = await ledger.hold({
      reference,
      accountId: wallet,
      amountMinor: 500n,
      orderRef: 'o1',
      reason: 'r',
    });
    expect(again).toEqual({ holdId: first.holdId, replayed: true });
    await expectLedgerError(
      ledger.hold({ reference, accountId: wallet, amountMinor: 501n, orderRef: 'o1', reason: 'r' }),
      'IDEMPOTENCY_CONFLICT',
    );
    expect((await ledger.getBalance(wallet)).heldMinor).toBe(500n);
  });
});

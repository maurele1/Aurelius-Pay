// Spec ch. 15 "Concurrence et double dépense": two concurrent 8 000 debits on 10 000 must not both succeed.
import { describe, expect, it } from 'vitest';
import { LedgerError } from '../../../services/api/src/ledger/ledger.errors.js';
import {
  TODAY,
  credit,
  debit,
  fundedWallet,
  openAccount,
  post,
  ref,
  useLedger,
} from './helpers.js';

const { ledger } = useLedger();

function tally(results: PromiseSettledResult<unknown>[]) {
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  const errors = results
    .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((r) => (r.reason instanceof LedgerError ? r.reason.code : String(r.reason)));
  return { ok, errors };
}

describe('concurrency', () => {
  it('20 parallel 8 000 XAF debits on a 10 000 XAF wallet: exactly one succeeds', async () => {
    const { wallet } = await fundedWallet(ledger, 10_000n);
    const payee = await openAccount(ledger, 'CUSTOMER_LIABILITY');

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        post(ledger, [debit(wallet, 8_000n), credit(payee, 8_000n)]),
      ),
    );

    const { ok, errors } = tally(results);
    expect(ok).toBe(1);
    expect(errors).toEqual(Array(19).fill('INSUFFICIENT_FUNDS'));
    expect((await ledger.getBalance(wallet)).postedMinor).toBe(2_000n);
    expect((await ledger.getBalance(payee)).postedMinor).toBe(8_000n);
  });

  it('20 parallel 8 000 XAF holds on a 10 000 XAF wallet: exactly one succeeds', async () => {
    const { wallet } = await fundedWallet(ledger, 10_000n);

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        ledger.hold({
          reference: ref('hold'),
          accountId: wallet,
          amountMinor: 8_000n,
          orderRef: ref('order'),
          reason: 'PAYMENT_AUTHORIZATION',
        }),
      ),
    );

    const { ok, errors } = tally(results);
    expect(ok).toBe(1);
    expect(errors).toEqual(Array(19).fill('INSUFFICIENT_FUNDS'));
    expect((await ledger.getBalance(wallet)).heldMinor).toBe(8_000n);
  });

  it('a hold and a direct debit racing for the same funds: exactly one succeeds', async () => {
    for (let round = 0; round < 10; round++) {
      const { bank, wallet } = await fundedWallet(ledger, 10_000n);
      const results = await Promise.allSettled([
        ledger.hold({
          reference: ref('hold'),
          accountId: wallet,
          amountMinor: 8_000n,
          orderRef: ref('order'),
          reason: 'PAYMENT_AUTHORIZATION',
        }),
        post(ledger, [debit(wallet, 8_000n), credit(bank, 8_000n)]),
      ]);
      expect(tally(results).ok).toBe(1);
    }
  });

  it('release and capture racing on the same hold: exactly one wins', async () => {
    for (let round = 0; round < 10; round++) {
      const { wallet } = await fundedWallet(ledger, 10_000n);
      const payee = await openAccount(ledger, 'CUSTOMER_LIABILITY');
      const { holdId } = await ledger.hold({
        reference: ref('hold'),
        accountId: wallet,
        amountMinor: 8_000n,
        orderRef: ref('order'),
        reason: 'PAYMENT_AUTHORIZATION',
      });

      const [capture, release] = await Promise.allSettled([
        ledger.captureHold({
          holdId,
          reference: ref('capture'),
          businessDate: TODAY,
          lines: [debit(wallet, 8_000n), credit(payee, 8_000n)],
        }),
        ledger.releaseHold(holdId),
      ]);

      const balance = await ledger.getBalance(wallet);
      expect(balance.heldMinor).toBe(0n);
      if (capture.status === 'fulfilled') {
        expect(release.status).toBe('rejected');
        expect(balance.postedMinor).toBe(2_000n);
      } else {
        expect(release.status).toBe('fulfilled');
        expect(balance.postedMinor).toBe(10_000n);
      }
    }
  });

  it('transfers in opposite directions between two wallets never deadlock', async () => {
    const { bank, wallet: a } = await fundedWallet(ledger, 100_000n);
    const b = await openAccount(ledger, 'CUSTOMER_LIABILITY');
    await post(ledger, [debit(bank, 100_000n), credit(b, 100_000n)]);

    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, i) =>
        i % 2 === 0
          ? post(ledger, [debit(a, 100n), credit(b, 100n)])
          : post(ledger, [debit(b, 100n), credit(a, 100n)]),
      ),
    );

    expect(tally(results)).toEqual({ ok: 40, errors: [] });
    expect((await ledger.getBalance(a)).postedMinor).toBe(100_000n);
    expect((await ledger.getBalance(b)).postedMinor).toBe(100_000n);
  });
});

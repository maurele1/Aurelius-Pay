// Spec ch. 15 examples A–E. Fees and taxes (100 and 25 FCFA) are the spec's FICTIONAL teaching values,
// used only here; they are not a tariff.
import { describe, expect, it } from 'vitest';
import {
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

const posted = async (id: string) => (await ledger.getBalance(id)).postedMinor;

describe('spec ch. 15 posting examples', () => {
  it('D: confirmed bank transfer of 100 000 debits the bank asset and credits the holder', async () => {
    const { bank, wallet } = await fundedWallet(ledger, 100_000n);
    expect(await posted(bank)).toBe(100_000n);
    expect(await posted(wallet)).toBe(100_000n);
  });

  it('A: transfer 10 000 + fee 100 + tax 25 debits the payer 10 125 in one balanced transaction', async () => {
    const { wallet: payer } = await fundedWallet(ledger, 100_000n);
    const payee = await openAccount(ledger, 'CUSTOMER_LIABILITY');
    const fees = await openAccount(ledger, 'FEE_REVENUE');
    const tax = await openAccount(ledger, 'TAX_PAYABLE');

    await post(ledger, [
      debit(payer, 10_125n),
      credit(payee, 10_000n),
      credit(fees, 100n),
      credit(tax, 25n),
    ]);

    expect(await posted(payer)).toBe(89_875n);
    expect(await posted(payee)).toBe(10_000n);
    expect(await posted(fees)).toBe(100n);
    expect(await posted(tax)).toBe(25n);
  });

  it('A: the same transfer is refused when the payer cannot cover the total including fee and tax', async () => {
    const { wallet: payer } = await fundedWallet(ledger, 10_124n);
    const payee = await openAccount(ledger, 'CUSTOMER_LIABILITY');
    const fees = await openAccount(ledger, 'FEE_REVENUE');
    const tax = await openAccount(ledger, 'TAX_PAYABLE');

    await expectLedgerError(
      post(ledger, [
        debit(payer, 10_125n),
        credit(payee, 10_000n),
        credit(fees, 100n),
        credit(tax, 25n),
      ]),
      'INSUFFICIENT_FUNDS',
    );
    expect(await posted(payer)).toBe(10_124n);
    expect(await posted(payee)).toBe(0n);
  });

  it('B: cash deposit of 20 000 at a prefunded agent moves agent e-money to the customer, no new bank asset', async () => {
    const { bank, wallet: agent } = await fundedWallet(ledger, 0n).then(async (x) => {
      const agentAcct = await openAccount(ledger, 'AGENT_LIABILITY');
      await post(ledger, [debit(x.bank, 50_000n), credit(agentAcct, 50_000n)]); // agent prefunding
      return { bank: x.bank, wallet: agentAcct };
    });
    const customer = await openAccount(ledger, 'CUSTOMER_LIABILITY');

    await post(ledger, [debit(agent, 20_000n), credit(customer, 20_000n)]);

    expect(await posted(agent)).toBe(30_000n);
    expect(await posted(customer)).toBe(20_000n);
    expect(await posted(bank)).toBe(50_000n); // unchanged: cash changed hands, not bank money
  });

  it('B: an agent cannot accept a deposit beyond its prefunded e-money', async () => {
    const agent = await openAccount(ledger, 'AGENT_LIABILITY');
    const customer = await openAccount(ledger, 'CUSTOMER_LIABILITY');
    await expectLedgerError(
      post(ledger, [debit(agent, 20_000n), credit(customer, 20_000n)]),
      'INSUFFICIENT_FUNDS',
    );
  });

  it('C: cash withdrawal of 20 000 credits the agent once, even when the confirmation is resent', async () => {
    const { wallet: customer } = await fundedWallet(ledger, 20_000n);
    const agent = await openAccount(ledger, 'AGENT_LIABILITY');
    const reference = ref('cash-withdrawal');

    const first = await post(ledger, [debit(customer, 20_000n), credit(agent, 20_000n)], reference);
    const resent = await post(
      ledger,
      [debit(customer, 20_000n), credit(agent, 20_000n)],
      reference,
    );

    expect(first.replayed).toBe(false);
    expect(resent).toEqual({ transactionId: first.transactionId, replayed: true });
    expect(await posted(customer)).toBe(0n);
    expect(await posted(agent)).toBe(20_000n);
  });

  it('E: remitting 25 of collected tax debits the tax payable and credits the settlement asset used', async () => {
    const { bank, wallet: payer } = await fundedWallet(ledger, 10_125n);
    const payee = await openAccount(ledger, 'CUSTOMER_LIABILITY');
    const fees = await openAccount(ledger, 'FEE_REVENUE');
    const tax = await openAccount(ledger, 'TAX_PAYABLE');
    await post(ledger, [
      debit(payer, 10_125n),
      credit(payee, 10_000n),
      credit(fees, 100n),
      credit(tax, 25n),
    ]);

    await post(ledger, [debit(tax, 25n), credit(bank, 25n)]);

    expect(await posted(tax)).toBe(0n);
    expect(await posted(bank)).toBe(10_100n);
  });
});

import { describe, expect, it } from 'vitest';
import {
  agentShop,
  bankSettles,
  depositProofs,
  depositQuote,
  floatOf,
  fundFloat,
  linkAgent,
  openTill,
  postDeposit,
  requestLiquidity,
} from '../../e2e/src/agents-harness.js';
import { grant } from '../../e2e/src/business-harness.js';
import { signUpActive, useApi } from '../../e2e/src/harness.js';
import { balanceOf } from '../../e2e/src/payments-harness.js';

/** Phase 6 part 1 (ADR-0008): cash deposits and liquidity under concurrency, and what the database refuses. */
const { ctx, http } = useApi();

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

describe('cash deposits under concurrency', () => {
  it('concurrent deposits at one point never spend more float than there is (TC-C01)', async () => {
    const shop = await agentShop(http);
    await fundFloat(http, shop.owner, shop.orgId, '10000');
    const customer = await signUpActive(http);
    const before = (await balanceOf(http, customer)).available;
    // Three operators, each at its own till, prepare 4 000 each, then post at the same moment.
    const prepared = [];
    for (let i = 0; i < 3; i++) {
      const person = await signUpActive(http);
      await grant(http, shop.owner, shop.orgId, person, 'CASHIER', shop.pointId);
      const op = await linkAgent(http, person);
      const tillId = await openTill(http, op, shop.pointId, '0');
      const q = await depositQuote(http, op, tillId, customer, '4000');
      expect(q.status).toBe(201);
      prepared.push({ op, body: await depositProofs(http, op, q.body.cash_deposit_quote_id) });
    }
    const results = await Promise.all(prepared.map((p) => postDeposit(http, p.op, p.body)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 422]);
    expect(results.find((r) => r.status === 422)!.body.error.details).toMatchObject({
      reason: 'AGENT_FLOAT',
    });
    expect((await balanceOf(http, customer)).available).toBe(before + 8000n);
    // 10 000 − 8 000 + two FICTIONAL commissions of 20.
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(2040n);
    const ops = await ctx.owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.cash_operations WHERE organization_id = $1`,
      [shop.orgId],
    );
    expect(ops.rows[0]!.n).toBe(2);
    await verifyLedger();
  });

  it('one quote makes one deposit, even posted twice at once with two proofs (TC-C08)', async () => {
    const shop = await agentShop(http);
    await fundFloat(http, shop.owner, shop.orgId, '50000');
    const customer = await signUpActive(http);
    const before = (await balanceOf(http, customer)).available;
    const tillId = await openTill(http, shop.owner, shop.pointId);
    const q = await depositQuote(http, shop.owner, tillId, customer, '7000');
    shop.owner.agentAuthenticator.reportsZeroCounter = true;
    const a = await depositProofs(http, shop.owner, q.body.cash_deposit_quote_id);
    const b = await depositProofs(http, shop.owner, q.body.cash_deposit_quote_id);
    const results = await Promise.all([
      postDeposit(http, shop.owner, a),
      postDeposit(http, shop.owner, b),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await balanceOf(http, customer)).available).toBe(before + 7000n);
    await verifyLedger();
  });

  it('posts example B: the agent float pays the customer, the commission on its own lines', async () => {
    const shop = await agentShop(http);
    const liquidityId = await fundFloat(http, shop.owner, shop.orgId, '50000');
    const customer = await signUpActive(http);
    const tillId = await openTill(http, shop.owner, shop.pointId);
    const q = await depositQuote(http, shop.owner, tillId, customer, '20000');
    const done = await postDeposit(
      http,
      shop.owner,
      await depositProofs(http, shop.owner, q.body.cash_deposit_quote_id),
    );
    expect(done.status).toBe(201);
    const lines = (reference: string) =>
      ctx.owner
        .query<{ family: string; side: string; amount_minor: string }>(
          `SELECT a.family, l.side, l.amount_minor::text
             FROM ledger.journal_transactions t
             JOIN ledger.journal_entries l ON l.transaction_id = t.id
             JOIN ledger.ledger_accounts a ON a.id = l.account_id
            WHERE t.reference = $1 ORDER BY l.side, a.family`,
          [reference],
        )
        .then((r) => r.rows);
    const id = done.body.cash_operation_id as string;
    expect(await lines(`cash-deposit:${id}`)).toEqual([
      { family: 'AGENT_LIABILITY', side: 'DEBIT', amount_minor: '20000' },
      { family: 'CUSTOMER_LIABILITY', side: 'CREDIT', amount_minor: '20000' },
    ]);
    expect(await lines(`agent-commission:${id}`)).toEqual([
      { family: 'AGENT_COMMISSION_EXPENSE', side: 'DEBIT', amount_minor: '100' },
      { family: 'AGENT_LIABILITY', side: 'CREDIT', amount_minor: '100' },
    ]);
    expect(await lines(`liquidity:${liquidityId}`)).toEqual([
      { family: 'PROTECTED_BANK_ASSET', side: 'DEBIT', amount_minor: '50000' },
      { family: 'AGENT_LIABILITY', side: 'CREDIT', amount_minor: '50000' },
    ]);
    await verifyLedger();
  });

  it('credits a settlement once, even when the bank sends it twice at once (TC-C06)', async () => {
    const shop = await agentShop(http);
    const req = await requestLiquidity(http, shop.owner, shop.orgId, '40000');
    const ref = req.body.bank_transfer.transfer_reference as string;
    const results = await Promise.all([
      bankSettles(http, ref, '40000', { settlementReference: `SIMBANK-DUP-${ref}` }),
      bankSettles(http, ref, '40000', { settlementReference: `SIMBANK-DUP-${ref}` }),
      bankSettles(http, ref, '40000'),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(results.filter((r) => r.body.outcome === 'CREDITED' && !r.body.replayed)).toHaveLength(
      1,
    );
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(40000n);
    await verifyLedger();
  });
});

describe('the database guards agents and cash', () => {
  it('refuses changed deposits, credits without settlement, self-approvals and other agents', async () => {
    const shop = await agentShop(http);
    await fundFloat(http, shop.owner, shop.orgId, '30000');
    const customer = await signUpActive(http);
    const tillId = await openTill(http, shop.owner, shop.pointId);
    const q = await depositQuote(http, shop.owner, tillId, customer, '5000');
    const done = await postDeposit(
      http,
      shop.owner,
      await depositProofs(http, shop.owner, q.body.cash_deposit_quote_id),
    );
    const opId = done.body.cash_operation_id as string;
    const big = await requestLiquidity(http, shop.owner, shop.orgId, '1500000');
    const bigId = big.body.liquidity_request_id as string;

    const app = await ctx.owner.connect();
    try {
      await app.query('SET ROLE aurelius_app');
      const refuse = async (sql: string, params: unknown[], error: RegExp) => {
        await app.query('SAVEPOINT g');
        const outcome = await app.query(sql, params).then(
          () => 'accepted',
          (err: Error) => err.message,
        );
        await app.query('ROLLBACK TO SAVEPOINT g');
        expect(outcome).toMatch(error);
      };
      await app.query('BEGIN');
      await refuse(
        'UPDATE app.cash_operations SET principal_minor = 1 WHERE id = $1',
        [opId],
        /permission denied/,
      );
      await refuse('DELETE FROM app.cash_operations', [], /permission denied/);
      await refuse(
        'UPDATE app.cash_deposit_quotes SET principal_minor = 1 WHERE id = $1',
        [q.body.cash_deposit_quote_id],
        /permission denied/,
      );
      // A second deposit from the same quote.
      await refuse(
        `INSERT INTO app.cash_operations (kind, deposit_quote_id, organization_id, location_id,
           till_id, operator_user_id, customer_account_id, currency, principal_minor, fee_minor,
           tax_total_minor, cash_in_minor, commission_minor, status, journal_transaction_id,
           commission_transaction_id, receipt_number, completed_at)
         SELECT kind, deposit_quote_id, organization_id, location_id, till_id, operator_user_id,
                customer_account_id, currency, principal_minor, fee_minor, tax_total_minor,
                cash_in_minor, commission_minor, status, journal_transaction_id,
                commission_transaction_id, 'DP-0000000000', completed_at
           FROM app.cash_operations WHERE id = $1`,
        [opId],
        /cash_operations_deposit_quote_id_key|duplicate key/,
      );
      // Float credited without a confirmed settlement, or without the second approver.
      await refuse(
        `UPDATE app.liquidity_requests SET status = 'SETTLED' WHERE id = $1`,
        [bigId],
        /INVALID_STATUS_TRANSITION/,
      );
      await refuse(
        'UPDATE app.liquidity_requests SET approved_by = requested_by, approved_at = now() WHERE id = $1',
        [bigId],
        /liquidity_requests_check|violates check constraint/,
      );
      await refuse(
        'UPDATE app.liquidity_requests SET amount_minor = 1 WHERE id = $1',
        [bigId],
        /REQUEST_IMMUTABLE/,
      );
      // The float of an agent never changes; a point is a CASH location.
      await refuse(
        `UPDATE app.agent_profiles SET float_ledger_account_id = gen_random_uuid() WHERE organization_id = $1`,
        [shop.orgId],
        /AGENT_IMMUTABLE/,
      );
      // Who counted never reviews; a till only closes.
      await refuse(
        `UPDATE app.agent_till_counts SET reviewed_by = counted_by, reviewed_at = now()
          WHERE till_id = $1`,
        [tillId],
        /agent_till_counts_check|violates check constraint/,
      );
      await refuse(
        `UPDATE app.agent_tills SET operator_user_id = gen_random_uuid() WHERE id = $1`,
        [tillId],
        /TILL_IMMUTABLE/,
      );
      await app.query('ROLLBACK');
    } finally {
      await app.query('RESET ROLE');
      app.release();
    }

    // Even the schema owner cannot change a completed deposit.
    await expect(
      ctx.owner.query('UPDATE app.cash_operations SET principal_minor = 1 WHERE id = $1', [opId]),
    ).rejects.toThrow(/OPERATION_IMMUTABLE/);
    // Once the till is closed, the database refuses a quote at it.
    await ctx.owner.query(
      `UPDATE app.agent_tills SET status = 'CLOSED', closed_at = now() WHERE id = $1`,
      [tillId],
    );
    await expect(
      ctx.owner.query(
        `INSERT INTO app.cash_deposit_quotes (organization_id, location_id, till_id, operator_user_id,
           float_ledger_account_id, customer_account_id, currency, principal_minor, fee_minor,
           tax_total_minor, cash_in_minor, recipient_credit_minor, fee_rule_id, taxes,
           commission_rule_id, commission_minor, placeholder_pricing, quote_hash, expires_at)
         SELECT organization_id, location_id, till_id, operator_user_id, float_ledger_account_id,
                customer_account_id, currency, principal_minor, fee_minor, tax_total_minor,
                cash_in_minor, recipient_credit_minor, fee_rule_id, taxes, commission_rule_id,
                commission_minor, placeholder_pricing, quote_hash, expires_at
           FROM app.cash_deposit_quotes WHERE id = $1`,
        [q.body.cash_deposit_quote_id],
      ),
    ).rejects.toThrow(/CASH_MISMATCH/);
    await verifyLedger();
  });
});

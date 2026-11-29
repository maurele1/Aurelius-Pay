import { describe, expect, it } from 'vitest';
import {
  acceptWithdrawal,
  agentShop,
  confirmDelivery,
  floatOf,
  linkAgent,
  openDispute,
  openTill,
  postWithdrawal,
  reserveWithdrawal,
  startDelivery,
  withdrawalProofs,
  withdrawalQuote,
} from '../../e2e/src/agents-harness.js';
import { grant } from '../../e2e/src/business-harness.js';
import { signUpActive, useApi } from '../../e2e/src/harness.js';
import { balanceOf, fund } from '../../e2e/src/payments-harness.js';

/** Phase 6 part 2 (ADR-0009): withdrawals under concurrency, and what the database refuses. */
const { ctx, http } = useApi();

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

const lines = (reference: string) =>
  ctx.owner
    .query<{ family: string; side: string; amount_minor: string }>(
      `SELECT a.family, l.side, l.amount_minor::text
         FROM ledger.journal_transactions t
         JOIN ledger.journal_entries l ON l.transaction_id = t.id
         JOIN ledger.ledger_accounts a ON a.id = l.account_id
        WHERE t.reference = $1 ORDER BY l.side, a.family, l.amount_minor`,
      [reference],
    )
    .then((r) => r.rows);

describe('cash withdrawals under concurrency', () => {
  it('two withdrawals of 8 000 on 10 000 never both reserve', async () => {
    const shop = await agentShop(http);
    await openTill(http, shop.owner, shop.pointId);
    const customer = await signUpActive(http);
    await fund(ctx.owner, customer.accountId!, 10_000n);
    const bodies = [];
    for (let i = 0; i < 2; i++) {
      const q = await withdrawalQuote(http, customer, shop.pointId, '8000');
      expect(q.status).toBe(201);
      bodies.push(await withdrawalProofs(http, customer, q.body.cash_withdrawal_quote_id));
    }
    const results = await Promise.all(bodies.map((b) => postWithdrawal(http, customer, b)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(results.find((r) => r.status === 422)!.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(await balanceOf(http, customer)).toEqual({
      posted: 10_000n,
      held: 8_088n,
      available: 1_912n,
    });
    await verifyLedger();
  });

  it('two operators accepting the same code at once: one accepts (TC-C03)', async () => {
    const shop = await agentShop(http);
    const customer = await signUpActive(http);
    await fund(ctx.owner, customer.accountId!, 50_000n);
    const ops = [];
    for (let i = 0; i < 2; i++) {
      const person = await signUpActive(http);
      await grant(http, shop.owner, shop.orgId, person, 'CASHIER', shop.pointId);
      const op = await linkAgent(http, person);
      ops.push({ op, tillId: await openTill(http, op, shop.pointId, '100000') });
    }
    const r = await reserveWithdrawal(http, customer, shop.pointId, '10000');
    const results = await Promise.all(
      ops.map((o) => acceptWithdrawal(http, o.op, r.operationId, o.tillId, r.code)),
    );
    expect(results.map((x) => x.status).sort()).toEqual([200, 409]);
  });

  it('debits once and credits the float once, even when the delivery is confirmed twice at once (example C)', async () => {
    const shop = await agentShop(http);
    const tillId = await openTill(http, shop.owner, shop.pointId, '100000');
    const customer = await signUpActive(http);
    await fund(ctx.owner, customer.accountId!, 50_000n);
    const floatBefore = await floatOf(http, shop.owner, shop.orgId);
    const r = await reserveWithdrawal(http, customer, shop.pointId, '20000');
    await acceptWithdrawal(http, shop.owner, r.operationId, tillId, r.code).expect(200);
    await startDelivery(http, shop.owner, r.operationId).expect(200);
    const results = await Promise.all([
      confirmDelivery(http, shop.owner, r.operationId),
      confirmDelivery(http, shop.owner, r.operationId),
      confirmDelivery(http, shop.owner, r.operationId),
    ]);
    expect(results.map((x) => x.status)).toEqual([200, 200, 200]);
    expect(results.every((x) => x.body.status === 'COMPLETED')).toBe(true);
    expect(await balanceOf(http, customer)).toEqual({
      posted: 29_780n,
      held: 0n,
      available: 29_780n,
    });
    expect(await floatOf(http, shop.owner, shop.orgId)).toBe(floatBefore + 20_000n + 100n);

    // Example C: the customer debited by the total, the float credited by the cash handed over,
    // the FICTIONAL fee and tax on their own lines, the commission on its own transaction.
    expect(await lines(`cash-withdrawal:${r.operationId}`)).toEqual([
      { family: 'CUSTOMER_LIABILITY', side: 'DEBIT', amount_minor: '20220' },
      { family: 'AGENT_LIABILITY', side: 'CREDIT', amount_minor: '20000' },
      { family: 'TAX_PAYABLE', side: 'CREDIT', amount_minor: '20' },
      { family: 'FEE_REVENUE', side: 'CREDIT', amount_minor: '200' },
    ]);
    expect(await lines(`agent-commission:${r.operationId}`)).toEqual([
      { family: 'AGENT_COMMISSION_EXPENSE', side: 'DEBIT', amount_minor: '100' },
      { family: 'AGENT_LIABILITY', side: 'CREDIT', amount_minor: '100' },
    ]);
    const events = await ctx.owner.query<{ to_status: string }>(
      'SELECT to_status FROM app.cash_operation_events WHERE operation_id = $1 ORDER BY id',
      [r.operationId],
    );
    expect(events.rows.map((e) => e.to_status)).toEqual([
      'CREATED',
      'AUTHORIZED',
      'FUNDS_RESERVED',
      'ACCEPTED',
      'DELIVERY_IN_PROGRESS',
      'DELIVERY_DECLARED',
      'COMPLETED',
    ]);
    await verifyLedger();
  });

  it('a cancellation racing the acceptance either releases or engages, never both', async () => {
    const shop = await agentShop(http);
    const tillId = await openTill(http, shop.owner, shop.pointId, '100000');
    const customer = await signUpActive(http);
    await fund(ctx.owner, customer.accountId!, 50_000n);
    for (let i = 0; i < 3; i++) {
      const r = await reserveWithdrawal(http, customer, shop.pointId, '5000');
      const [cancel, accept] = await Promise.all([
        http()
          .post(`/v1/cash-operations/${r.operationId}/cancel`)
          .set({ Authorization: `Bearer ${customer.accessToken}` }),
        acceptWithdrawal(http, shop.owner, r.operationId, tillId, r.code),
      ]);
      expect(cancel.status).toBe(200);
      // Cancelled after acceptance is allowed (nothing handed over yet); either way, no hold left.
      expect([200, 409]).toContain(accept.status);
      const { rows } = await ctx.owner.query<{ status: string; hold: string }>(
        `SELECT c.status, h.status AS hold FROM app.cash_operations c
           JOIN ledger.funds_holds h ON h.id = c.hold_id WHERE c.id = $1`,
        [r.operationId],
      );
      expect(rows[0]).toEqual({ status: 'CANCELLED', hold: 'RELEASED' });
    }
    expect((await balanceOf(http, customer)).held).toBe(0n);
    await verifyLedger();
  });
});

describe('the database guards withdrawals and disputes (TC-F05, TC-F06)', () => {
  it('refuses changed withdrawals, refunds after a delivery, and rewritten cases', async () => {
    const shop = await agentShop(http);
    const tillId = await openTill(http, shop.owner, shop.pointId, '100000');
    const customer = await signUpActive(http);
    await fund(ctx.owner, customer.accountId!, 50_000n);
    const reserved = await reserveWithdrawal(http, customer, shop.pointId, '3000');
    const inDelivery = await reserveWithdrawal(http, customer, shop.pointId, '4000');
    await acceptWithdrawal(
      http,
      shop.owner,
      inDelivery.operationId,
      tillId,
      inDelivery.code,
    ).expect(200);
    await startDelivery(http, shop.owner, inDelivery.operationId).expect(200);
    // One wrong code on the reserved withdrawal: the count never goes back.
    await acceptWithdrawal(http, shop.owner, reserved.operationId, tillId, '00000000').expect(400);
    const dispute = await openDispute(http, customer.accessToken, {
      category: 'CASH_NOT_RECEIVED',
      cash_operation_id: inDelivery.operationId,
      description: 'Nothing received',
    });
    expect(dispute.status).toBe(201);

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
      // Amounts, code and hold are not the app's to change; nothing is deleted.
      await refuse(
        'UPDATE app.cash_operations SET principal_minor = 1 WHERE id = $1',
        [reserved.operationId],
        /permission denied/,
      );
      await refuse(
        'DELETE FROM app.cash_operations WHERE id = $1',
        [reserved.operationId],
        /permission denied/,
      );
      await refuse('DELETE FROM app.disputes', [], /permission denied/);
      await refuse(
        'UPDATE app.disputes SET status = $2 WHERE id = $1',
        [dispute.body.dispute_id, 'RESOLVED'],
        // The app may now record a decision (ADR-0014), never an outcome without one.
        /disputes_resolution|APPROVAL_REQUIRED/,
      );
      await refuse(
        'UPDATE app.cash_withdrawal_quotes SET principal_minor = 1',
        [],
        /permission denied/,
      );
      // Ending a withdrawal without releasing its reservation, or completing it without the capture.
      await refuse(
        `UPDATE app.cash_operations SET status = 'CANCELLED' WHERE id = $1`,
        [reserved.operationId],
        /the reservation is released first/,
      );
      await refuse(
        `UPDATE app.cash_operations SET status = 'ACCEPTED', till_id = $2,
                operator_user_id = gen_random_uuid(), accepted_at = now() WHERE id = $1`,
        [reserved.operationId, tillId],
        /AGENT_UNAVAILABLE|violates foreign key/,
      );
      // A delivery in doubt never goes back to the customer by itself.
      await refuse(
        `UPDATE app.cash_operations SET status = 'CANCELLED' WHERE id = $1`,
        [inDelivery.operationId],
        /INVALID_STATUS_TRANSITION/,
      );
      await refuse(
        `UPDATE app.cash_operations SET status = 'EXPIRED' WHERE id = $1`,
        [inDelivery.operationId],
        /INVALID_STATUS_TRANSITION/,
      );
      await refuse(
        `UPDATE app.cash_operations SET delivery_started_at = now() - interval '1 day' WHERE id = $1`,
        [inDelivery.operationId],
        /OPERATION_IMMUTABLE/,
      );
      await refuse(
        `UPDATE app.cash_operations SET code_attempts = 0 WHERE id = $1`,
        [reserved.operationId],
        /OPERATION_IMMUTABLE/,
      );
      // A case for a customer who is not the operation's.
      await refuse(
        `INSERT INTO app.disputes (reference, category, opened_via, opened_by_user_id,
           customer_user_id, cash_operation_id, description)
         SELECT 'DS-ZZZZZZZZZZ', 'CASH_NOT_RECEIVED', 'CUSTOMER', u.id, u.id, $1, 'forged case'
           FROM app.users u WHERE u.id NOT IN (SELECT user_id FROM app.payment_accounts WHERE id = $2)
          LIMIT 1`,
        [inDelivery.operationId, customer.accountId],
        /CASH_MISMATCH/,
      );
      await refuse(
        'UPDATE app.dispute_evidence SET content = $1',
        ['changed'],
        /permission denied/,
      );
      await app.query('ROLLBACK');
    } finally {
      await app.query('RESET ROLE');
      app.release();
    }

    // Even the schema owner cannot rewrite a withdrawal's quote, code or case.
    await expect(
      ctx.owner.query('UPDATE app.cash_operations SET code_hash = $2 WHERE id = $1', [
        reserved.operationId,
        'a'.repeat(64),
      ]),
    ).rejects.toThrow(/OPERATION_IMMUTABLE/);
    await expect(
      ctx.owner.query('UPDATE app.disputes SET description = $2 WHERE id = $1', [
        dispute.body.dispute_id,
        'rewritten',
      ]),
    ).rejects.toThrow(/DISPUTE_IMMUTABLE/);
    await expect(
      ctx.owner.query('DELETE FROM app.disputes WHERE id = $1', [dispute.body.dispute_id]),
    ).rejects.toThrow(/DISPUTE_IMMUTABLE/);
    await expect(
      ctx.owner.query(`UPDATE app.cash_operations SET status = 'FUNDS_RESERVED' WHERE id = $1`, [
        inDelivery.operationId,
      ]),
    ).rejects.toThrow(/INVALID_STATUS_TRANSITION/);
    await verifyLedger();
  });
});

import { describe, expect, it } from 'vitest';
import { contributionQuote, myContribution, startedGroup } from '../../e2e/src/groups-harness.js';
import { useApi } from '../../e2e/src/harness.js';
import { authorize, balanceOf, order, proofs } from '../../e2e/src/payments-harness.js';

/** Phase 7 part 3 (ADR-0012): tontine contributions under concurrency, and the database guards. */
const { ctx, http } = useApi();

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

describe('tontine money', () => {
  it('two payments of one contribution at the same moment pay it once', async () => {
    const { groupId, users } = await startedGroup(http, ctx.owner);
    const [a, b] = users;
    const mine = await myContribution(http, b!, groupId, 1);
    const q1 = await contributionQuote(http, b!, mine.contribution_id!);
    const q2 = await contributionQuote(http, b!, mine.contribution_id!);
    const o1 = await order(http, b!, q1.body.quote_id as string);
    const o2 = await order(http, b!, q2.body.quote_id as string);
    b!.authenticator.reportsZeroCounter = true;
    const bodies = [await proofs(http, b!, o1), await proofs(http, b!, o2)];
    const aBefore = (await balanceOf(http, a!)).available;
    const results = await Promise.all([
      authorize(http, b!, o1, bodies[0]!),
      authorize(http, b!, o2, bodies[1]!),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await balanceOf(http, b!)).available).toBe(200000n - 10110n);
    expect((await balanceOf(http, a!)).available).toBe(aBefore + 10000n);
    const paid = await ctx.owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.payment_orders WHERE contribution_id = $1 AND status = 'COMPLETED'",
      [mine.contribution_id],
    );
    expect(paid.rows[0]!.n).toBe(1);
    await verifyLedger();
  });

  it('posts the contribution to the beneficiary, fee and tax to their own accounts', async () => {
    const { groupId, users } = await startedGroup(http, ctx.owner);
    const b = users[1]!;
    const mine = await myContribution(http, b, groupId, 1);
    const q = await contributionQuote(http, b, mine.contribution_id!);
    const o = await order(http, b, q.body.quote_id as string);
    expect((await authorize(http, b, o, await proofs(http, b, o))).status).toBe(201);
    const entries = await ctx.owner.query<{ family: string; side: string; amount_minor: string }>(
      `SELECT a.family, l.side, l.amount_minor::text
         FROM ledger.journal_transactions t
         JOIN ledger.journal_entries l ON l.transaction_id = t.id
         JOIN ledger.ledger_accounts a ON a.id = l.account_id
        WHERE t.reference = $1 ORDER BY l.side, l.amount_minor DESC`,
      [`payment:${o}`],
    );
    expect(entries.rows).toEqual([
      { family: 'CUSTOMER_LIABILITY', side: 'DEBIT', amount_minor: '10110' },
      { family: 'CUSTOMER_LIABILITY', side: 'CREDIT', amount_minor: '10000' },
      { family: 'FEE_REVENUE', side: 'CREDIT', amount_minor: '100' },
      { family: 'TAX_PAYABLE', side: 'CREDIT', amount_minor: '10' },
    ]);
    await verifyLedger();
  });
});

describe('the database guards tontines', () => {
  it('refuses a contribution marked paid without an order, a debit by someone else and deletions', async () => {
    const { groupId, users } = await startedGroup(http, ctx.owner);
    const [a, b] = users;
    const mine = await myContribution(http, b!, groupId, 1);
    const db = await ctx.owner.connect();
    try {
      await db.query('SET ROLE aurelius_app');
      // Only the member's completed order pays a contribution (TC-D08: no autonomous debit).
      await expect(
        db.query(
          "UPDATE app.contributions SET status = 'PAID', order_id = NULL, paid_at = now() WHERE id = $1",
          [mine.contribution_id],
        ),
      ).rejects.toThrow(/CONTRIBUTION_INVALID|contributions_check/);
      // A responsible's order for a member's contribution (TC-D09).
      const q = await contributionQuote(http, b!, mine.contribution_id!);
      const quote = await db.query<Record<string, unknown>>(
        'SELECT * FROM app.payment_quotes WHERE id = $1',
        [q.body.quote_id],
      );
      const row = quote.rows[0]!;
      const aUser = await db.query<{ user_id: string }>(
        'SELECT user_id FROM app.payment_accounts WHERE id = $1',
        [a!.accountId],
      );
      await expect(
        db.query(
          `INSERT INTO app.payment_orders (user_id, quote_id, operation_type, payer_account_id,
             payee_account_id, currency, principal_minor, fee_minor, tax_total_minor,
             total_debit_minor, status, contribution_id)
           VALUES ($1, $2, 'GROUP_CONTRIBUTION', $3, $4, 'XAF', $5, $6, $7, $8,
             'AWAITING_AUTHORIZATION', $9)`,
          [
            aUser.rows[0]!.user_id,
            row['id'],
            a!.accountId,
            row['payee_account_id'],
            row['principal_minor'],
            row['fee_minor'],
            row['tax_total_minor'],
            row['total_debit_minor'],
            mine.contribution_id,
          ],
        ),
      ).rejects.toThrow(/CONTRIBUTION_INVALID/);
      await expect(db.query('DELETE FROM app.contributions')).rejects.toThrow(/permission denied/);
      await expect(db.query('DELETE FROM app.group_consents')).rejects.toThrow(/permission denied/);
      // An accepted rule version never changes.
      await expect(
        db.query('UPDATE app.group_rule_versions SET contribution_minor = 1 WHERE group_id = $1', [
          groupId,
        ]),
      ).rejects.toThrow(/GROUP_IMMUTABLE/);
    } finally {
      await db.query('RESET ROLE');
      db.release();
    }
    const idx = await ctx.owner.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'payment_orders_contribution_paid_once_idx'",
    );
    expect(idx.rows[0]!.indexdef).toMatch(/UNIQUE INDEX .* \(contribution_id\) WHERE/);
    await verifyLedger();
  });
});

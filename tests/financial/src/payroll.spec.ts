import { describe, expect, it } from 'vitest';
import { useApi } from '../../e2e/src/harness.js';
import { balanceOf } from '../../e2e/src/payments-harness.js';
import {
  approve,
  approvedBatch,
  authorizeLine,
  createBatch,
  csvOf,
  employees,
  employer,
  fundEmployer,
  items,
  lineProofs,
  upload,
  validate,
} from '../../e2e/src/payroll-harness.js';
import { orgBalance } from '../../e2e/src/refunds-harness.js';

/** Phase 7 part 1 (ADR-0011): payroll under concurrency, its ledger lines, and the database guards. */
const { ctx, http } = useApi();

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

describe('payroll money', () => {
  it('posts net to the employee and fee and tax to the employer, nothing withheld (TC-D12)', async () => {
    const e = await employer(http);
    await fundEmployer(http, e.owner, e.orgId, '200000');
    const [a] = await employees(http, 1);
    const { items: lines } = await approvedBatch(http, e, [['NOV-1', a!.accountNumber!, '150000']]);
    const paid = await authorizeLine(
      http,
      e.approver,
      lines[0]!.payroll_item_id,
      await lineProofs(http, e.approver, lines[0]!.payroll_item_id),
    );
    expect(paid.status).toBe(201);
    const entries = await ctx.owner.query<{ family: string; side: string; amount_minor: string }>(
      `SELECT a.family, l.side, l.amount_minor::text
         FROM ledger.journal_transactions t
         JOIN ledger.journal_entries l ON l.transaction_id = t.id
         JOIN ledger.ledger_accounts a ON a.id = l.account_id
        WHERE t.reference = $1 ORDER BY l.side, l.amount_minor DESC`,
      [`payroll:${lines[0]!.payroll_item_id}`],
    );
    expect(entries.rows).toEqual([
      { family: 'BUSINESS_LIABILITY', side: 'DEBIT', amount_minor: '150110' },
      { family: 'CUSTOMER_LIABILITY', side: 'CREDIT', amount_minor: '150000' },
      { family: 'FEE_REVENUE', side: 'CREDIT', amount_minor: '100' },
      { family: 'TAX_PAYABLE', side: 'CREDIT', amount_minor: '10' },
    ]);
    expect((await balanceOf(http, a!)).available).toBe(150000n);
    await verifyLedger();
  });

  it('two payments of one line at the same moment pay it once (TC-D06)', async () => {
    const e = await employer(http);
    await fundEmployer(http, e.owner, e.orgId, '100000');
    const [a] = await employees(http, 1);
    const { items: lines } = await approvedBatch(http, e, [['L1', a!.accountNumber!, '30000']]);
    const id = lines[0]!.payroll_item_id;
    e.approver.businessAuthenticator.reportsZeroCounter = true;
    const proofs = [await lineProofs(http, e.approver, id), await lineProofs(http, e.approver, id)];
    const results = await Promise.all(proofs.map((p) => authorizeLine(http, e.approver, id, p)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await balanceOf(http, a!)).available).toBe(30000n);
    expect(await orgBalance(http, e.owner, e.orgId)).toBe(100000n - 30110n);
    await verifyLedger();
  });

  it('concurrent lines never take the employer account below zero', async () => {
    const e = await employer(http);
    // Enough for one line of 6 000 (+110), not for two.
    await fundEmployer(http, e.owner, e.orgId, '10000');
    const people = await employees(http, 2);
    const { items: lines } = await approvedBatch(
      http,
      e,
      people.map((p, i) => [`L${i}`, p.accountNumber!, '6000'] as [string, string, string]),
    );
    e.approver.businessAuthenticator.reportsZeroCounter = true;
    const proofs: object[] = [];
    for (const l of lines) proofs.push(await lineProofs(http, e.approver, l.payroll_item_id));
    const results = await Promise.all(
      lines.map((l, i) => authorizeLine(http, e.approver, l.payroll_item_id, proofs[i]!)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(results.find((r) => r.status === 422)!.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(await orgBalance(http, e.owner, e.orgId)).toBe(10000n - 6110n);
    await verifyLedger();
  });

  it('a new version uploaded while a line is being paid never pays the old version twice', async () => {
    const e = await employer(http);
    await fundEmployer(http, e.owner, e.orgId, '100000');
    const [a] = await employees(http, 1);
    const { batchId, items: lines } = await approvedBatch(http, e, [
      ['L1', a!.accountNumber!, '20000'],
    ]);
    const proofs = await lineProofs(http, e.approver, lines[0]!.payroll_item_id);
    const [paid, uploaded] = await Promise.all([
      authorizeLine(http, e.approver, lines[0]!.payroll_item_id, proofs),
      upload(http, e.owner, batchId, csvOf([['L1', a!.accountNumber!, '20000']])),
    ]);
    expect(uploaded.status).toBe(201);
    // Either the payment went first (then the new version skips the line) or the upload did.
    const checked = await validate(http, e.owner, batchId);
    const v2 = await items(http, e.owner, batchId);
    if (paid.status === 201) {
      expect(v2[0]!.status).toBe('SKIPPED');
    } else {
      expect(paid.status).toBe(409);
      expect(v2[0]!.status).toBe('PENDING');
    }
    expect(checked.body.version.status).toBe('VALIDATED');
    const total = await ctx.owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.payroll_items WHERE batch_id = $1 AND status = 'PAID'",
      [batchId],
    );
    expect(total.rows[0]!.n).toBe(paid.status === 201 ? 1 : 0);
    await verifyLedger();
  });
});

describe('the database guards payroll', () => {
  it('refuses self-approval, changed lines, payment by the preparer and a second payment', async () => {
    const e = await employer(http);
    await fundEmployer(http, e.owner, e.orgId, '100000');
    const [a] = await employees(http, 1);
    const batchId = (await createBatch(http, e.owner, e.orgId)).body.payroll_batch_id as string;
    await upload(http, e.owner, batchId, csvOf([['L1', a!.accountNumber!, '10000']])).expect(201);
    const checked = await validate(http, e.owner, batchId);

    const app = await ctx.owner.connect();
    try {
      await app.query('SET ROLE aurelius_app');
      // Two-person rule: the preparer never approves their own version.
      await expect(
        app.query(
          `UPDATE app.payroll_batch_versions
              SET status = 'APPROVED', approved_by = prepared_by, approved_at = now(),
                  content_hash = repeat('a', 64), payable_until = now() + interval '1 day'
            WHERE batch_id = $1`,
          [batchId],
        ),
      ).rejects.toThrow(/payroll_batch_versions_check/);
    } finally {
      await app.query('RESET ROLE');
      app.release();
    }

    await approve(http, e.approver, batchId, checked.body.version).expect(200);
    const [line] = await items(http, e.approver, batchId);
    const db = await ctx.owner.connect();
    try {
      await db.query('SET ROLE aurelius_app');
      // TC-D07: an approved line never changes, nor is it re-checked.
      await expect(
        db.query('UPDATE app.payroll_items SET net_minor = 1 WHERE id = $1', [
          line!.payroll_item_id,
        ]),
      ).rejects.toThrow(/PAYROLL_IMMUTABLE/);
      await expect(
        db.query("UPDATE app.payroll_items SET errors = '{ACCOUNT_UNKNOWN}' WHERE id = $1", [
          line!.payroll_item_id,
        ]),
      ).rejects.toThrow(/PAYROLL_IMMUTABLE/);
      await expect(
        db.query(
          "UPDATE app.payroll_batch_versions SET content_hash = repeat('b', 64) WHERE batch_id = $1",
          [batchId],
        ),
      ).rejects.toThrow(/PAYROLL_IMMUTABLE/);
      // The preparer never pays the lines they prepared.
      await expect(
        db.query(
          `UPDATE app.payroll_items SET status = 'FAILED', status_reason = 'TEST_REASON', paid_by = (
             SELECT prepared_by FROM app.payroll_batch_versions WHERE id = version_id)
            WHERE id = $1`,
          [line!.payroll_item_id],
        ),
      ).rejects.toThrow(/PAYROLL_NOT_PAYABLE/);
      await expect(db.query('DELETE FROM app.payroll_items')).rejects.toThrow(/permission denied/);
      await expect(db.query('DELETE FROM app.payroll_events')).rejects.toThrow(/permission denied/);
    } finally {
      await db.query('RESET ROLE');
      db.release();
    }

    // Paid once.
    const paid = await authorizeLine(
      http,
      e.approver,
      line!.payroll_item_id,
      await lineProofs(http, e.approver, line!.payroll_item_id),
    );
    expect(paid.status).toBe(201);
    // The last line of defence of TC-D06: one PAID line per employer, period and reference.
    const idx = await ctx.owner.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'payroll_items_paid_once_idx'",
    );
    expect(idx.rows[0]!.indexdef).toMatch(
      /UNIQUE INDEX .* \(organization_id, period, line_reference\) WHERE \(status = 'PAID'::text\)/,
    );
    await verifyLedger();
  });
});

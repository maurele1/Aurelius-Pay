import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from './harness.js';
import {
  decide,
  decideCase,
  openCase,
  opsRequest,
  queue,
  seedStaff,
  type StaffUser,
} from './ops-harness.js';
import { balanceOf, fund } from './payments-harness.js';

/**
 * Phase 8 part 3 (ADR-0015): pricing rules, reconciliation and adjustments, the daily ledger
 * check and the audit viewer, end to end through the API.
 */
const { ctx, http } = useApi();
let finance: StaffUser;
let finance2: StaffUser;
let compliance: StaffUser;
let support: StaffUser;
let auditor: StaffUser;

beforeAll(async () => {
  [finance, finance2, compliance, support, auditor] = await Promise.all([
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['COMPLIANCE']),
    seedStaff(http, ctx.owner, ['SUPPORT']),
    seedStaff(http, ctx.owner, ['AUDITOR']),
  ]);
});

const rules = async (staff: StaffUser) =>
  (await http().get('/v1/ops/pricing/rules').set(bearer(staff.accessToken)).expect(200)).body as {
    fee_rules: Array<Record<string, unknown>>;
    tax_rules: Array<Record<string, unknown>>;
    simulation: boolean;
  };

/** A planned change far in the future, so no other test's prices move. */
const later = (year: number) => `${year}-01-01T00:00:00.000Z`;

const refundFee = (effective: string) => ({
  rule_code: 'FICTIONAL_REFUND_FEE',
  operation_type: 'REFUND',
  country: 'CM',
  currency: 'XAF',
  min_amount_minor: '1',
  max_amount_minor: null,
  fixed_minor: '0',
  rate_bp: 0,
  floor_minor: '0',
  cap_minor: null,
  rounding: 'DOWN',
  effective_from: effective,
  justification: 'Test : nouvelle version planifiée',
});

async function mismatch(amount = '5000') {
  const res = await http()
    .post('/v1/ops/reconciliation-items')
    .set(bearer(finance.accessToken))
    .send({
      currency: 'XAF',
      difference_minor: amount,
      description: 'Relevé partenaire différent',
    });
  expect(res.status).toBe(201);
  return res.body as { reconciliation_item_id: string; reference: string };
}

describe('pricing rules (two people, new versions only)', () => {
  it('finance prepares a fee version; another finance member approves; the old one ends then', async () => {
    const before = await rules(finance);
    expect(before.simulation).toBe(true);
    const current = before.fee_rules.find(
      (r) => r['rule_code'] === 'FICTIONAL_REFUND_FEE' && r['state'] === 'IN_EFFECT',
    );
    expect(current).toBeDefined();

    const req = await opsRequest(http, finance, {
      kind: 'FEE_RULE_CHANGE',
      reason: 'Nouveau barème de remboursement',
      action: 'NEW_VERSION',
      rule: refundFee(later(2031)),
    }).expect(201);
    expect(req.body.approver_role).toBe('FINANCE');
    expect(req.body.payload.rule.placeholder).toBe('true');
    expect(req.body.payload.ends_rule_id).toBe(current!['rule_id']);

    // Never the initiator; never another role.
    expect((await decide(http, finance, req.body.request_id)).body.error.details.reason).toBe(
      'SELF_APPROVAL',
    );
    expect((await decide(http, compliance, req.body.request_id)).status).toBe(403);
    const ok = await decide(http, finance2, req.body.request_id).expect(201);
    expect(ok.body.status).toBe('APPROVED');

    const after = await rules(auditor);
    const versions = after.fee_rules.filter((r) => r['rule_code'] === 'FICTIONAL_REFUND_FEE');
    const planned = versions.find((r) => r['effective_from'] === later(2031))!;
    expect(planned['state']).toBe('PLANNED');
    expect(planned['prepared_by']).toBe(finance.userId);
    expect(planned['approved_by']).toBe(finance2.userId);
    expect(planned['request_id']).toBe(req.body.request_id);
    const ended = versions.find((r) => r['rule_id'] === current!['rule_id'])!;
    expect(ended['effective_to']).toBe(later(2031));
    expect(ended['state']).toBe('IN_EFFECT');
  });

  it('a tax change is approved by compliance, not finance', async () => {
    const req = await opsRequest(http, finance, {
      kind: 'TAX_RULE_CHANGE',
      reason: 'Taxe fictive planifiée',
      action: 'NEW_VERSION',
      rule: {
        tax_code: 'FICTIONAL_TAX_ON_REFUND_FEE',
        jurisdiction: 'CM',
        operation_type: 'REFUND',
        currency: 'XAF',
        legal_basis: 'PLACEHOLDER (simulation) : aucune base légale',
        collector: 'FICTIONAL_COLLECTOR',
        base: 'FEE',
        fixed_minor: '0',
        rate_bp: 1000,
        threshold_minor: '0',
        cap_minor: null,
        rounding: 'DOWN',
        effective_from: later(2032),
      },
    }).expect(201);
    expect(req.body.approver_role).toBe('COMPLIANCE');
    expect((await decide(http, finance2, req.body.request_id)).status).toBe(403);
    await decide(http, compliance, req.body.request_id).expect(201);
    const t = (await rules(compliance)).tax_rules.find(
      (r) => r['tax_code'] === 'FICTIONAL_TAX_ON_REFUND_FEE' && r['effective_from'] === later(2032),
    );
    expect(t?.['state']).toBe('PLANNED');
  });

  it('refuses a past date, an overlap, and readers without a finance role', async () => {
    const past = await opsRequest(http, finance, {
      kind: 'FEE_RULE_CHANGE',
      reason: 'Rétroactif interdit',
      action: 'NEW_VERSION',
      rule: refundFee('2020-01-01T00:00:00.000Z'),
    });
    expect(past.status).toBe(400);
    expect(past.body.error.details.reason).toBe('EFFECTIVE_DATE_PASSED');

    // Another code for the same operation and band overlaps the version in effect.
    const overlap = await opsRequest(http, finance, {
      kind: 'FEE_RULE_CHANGE',
      reason: 'Doublon de barème',
      action: 'NEW_VERSION',
      rule: { ...refundFee(later(2033)), rule_code: 'FICTIONAL_REFUND_FEE_BIS' },
    }).expect(201);
    const refused = await decide(http, finance2, overlap.body.request_id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.reason).toBe('RULE_OVERLAP');
    const still = await http()
      .get(`/v1/ops/requests/${overlap.body.request_id}`)
      .set(bearer(finance.accessToken))
      .expect(200);
    expect(still.body.status).toBe('PENDING');

    await http().get('/v1/ops/pricing/rules').set(bearer(support.accessToken)).expect(403);
  });
});

describe('reconciliation and adjustments', () => {
  it('a settlement mismatch is taken, then credited through suspense with two people', async () => {
    const customer = await signUpActive(http);
    const before = await balanceOf(http, customer);
    const item = await mismatch();
    const q = await queue(http, finance, 'reconciliation');
    expect(q.body.items.map((i: { case_id: string }) => i.case_id)).toContain(
      item.reconciliation_item_id,
    );

    // Nothing is resolved before someone takes the item.
    const early = await opsRequest(http, finance, {
      kind: 'RECONCILIATION_CLOSE',
      reason: 'Trop tôt pour clore',
      reconciliation_item_id: item.reconciliation_item_id,
    });
    expect(early.body.error.details.reason).toBe('CASE_NOT_TAKEN');
    await decideCase(http, finance, 'reconciliation', item.reconciliation_item_id, 'TAKE').expect(
      201,
    );
    const opened = await openCase(http, finance, 'reconciliation', item.reconciliation_item_id);
    expect(opened.body.can_request).toBe('ADJUSTMENT');
    expect(opened.body.details.reference).toBe(item.reference);

    const req = await opsRequest(http, finance, {
      kind: 'ADJUSTMENT',
      reason: 'Crédit dû selon le relevé',
      reconciliation_item_id: item.reconciliation_item_id,
      account_number: customer.accountNumber,
      direction: 'CREDIT',
      counterpart: 'SUSPENSE',
      amount_minor: '5000',
    }).expect(201);
    expect(req.body.case).toEqual({
      case_type: 'RECONCILIATION',
      case_id: item.reconciliation_item_id,
    });
    expect((await decide(http, finance, req.body.request_id)).status).toBe(403);
    const ok = await decide(http, finance2, req.body.request_id).expect(201);
    expect(ok.body.status).toBe('APPROVED');
    expect((await balanceOf(http, customer)).available - before.available).toBe(5000n);

    const done = await openCase(http, auditor, 'reconciliation', item.reconciliation_item_id);
    expect(done.body.status).toBe('RESOLVED');
    expect(done.body.details.resolution).toBe('ADJUSTED');
    const lines = await ctx.owner.query<{ family: string; side: string; amount_minor: string }>(
      `SELECT a.family::text, e.side::text, e.amount_minor::text
         FROM ledger.journal_transactions t JOIN ledger.journal_entries e ON e.transaction_id = t.id
         JOIN ledger.ledger_accounts a ON a.id = e.account_id
        WHERE t.reference = $1 ORDER BY e.line_no`,
      [`adjustment:${req.body.request_id}`],
    );
    expect(lines.rows).toEqual([
      { family: 'SUSPENSE', side: 'DEBIT', amount_minor: '5000' },
      { family: 'CUSTOMER_LIABILITY', side: 'CREDIT', amount_minor: '5000' },
    ]);
    const check = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
    expect(check.rows).toEqual([]);
  });

  it('an adjustment never makes a balance negative; an item can close without money', async () => {
    const customer = await signUpActive(http);
    await fund(ctx.owner, customer.accountId!, 1_000n);
    const item = await mismatch('-3000');
    await decideCase(http, finance, 'reconciliation', item.reconciliation_item_id, 'TAKE').expect(
      201,
    );
    const debit = await opsRequest(http, finance, {
      kind: 'ADJUSTMENT',
      reason: 'Débit trop élevé',
      reconciliation_item_id: item.reconciliation_item_id,
      account_number: customer.accountNumber,
      direction: 'DEBIT',
      counterpart: 'LOSSES_AND_RETURNS',
      amount_minor: '3000',
    });
    expect(debit.status).toBe(409);
    expect(debit.body.error.details.reason).toBe('ADJUSTMENT_WOULD_OVERDRAW');

    await decideCase(
      http,
      finance,
      'reconciliation',
      item.reconciliation_item_id,
      'NOTE',
      'Écart expliqué par un relevé en retard',
    ).expect(201);
    const close = await opsRequest(http, finance, {
      kind: 'RECONCILIATION_CLOSE',
      reason: 'Relevé corrigé par le partenaire',
      reconciliation_item_id: item.reconciliation_item_id,
    }).expect(201);
    // One pending resolution at a time.
    const second = await opsRequest(http, finance2, {
      kind: 'RECONCILIATION_CLOSE',
      reason: 'Deuxième demande',
      reconciliation_item_id: item.reconciliation_item_id,
    });
    expect(second.body.error.details.reason).toBe('REQUEST_PENDING');
    await decide(http, finance2, close.body.request_id).expect(201);
    const done = await openCase(http, finance, 'reconciliation', item.reconciliation_item_id);
    expect(done.body.details.resolution).toBe('CLOSED_NO_ADJUSTMENT');
    expect(done.body.decisions.map((d: { decision: string }) => d.decision)).toEqual([
      'TAKE',
      'NOTE',
    ]);
    expect((await balanceOf(http, customer)).available).toBe(1_000n);
  });

  it('the reconciliation queue is for finance and auditors only', async () => {
    await queue(http, support, 'reconciliation').expect(403);
    await queue(http, auditor, 'reconciliation').expect(200);
    const report = await http()
      .post('/v1/ops/reconciliation-items')
      .set(bearer(auditor.accessToken))
      .send({ currency: 'XAF', difference_minor: '10', description: 'Pas autorisé' });
    expect(report.status).toBe(403);
  });
});

describe('daily ledger check', () => {
  it('passes on a consistent ledger and runs once per business date', async () => {
    const first = await ctx.owner.query(
      `SELECT * FROM app.run_ledger_check('2001-01-01', '2 days')`,
    );
    expect(first.rows[0].status).toBe('PASSED');
    const again = await ctx.owner.query(
      `SELECT * FROM app.run_ledger_check('2001-01-01', '2 days')`,
    );
    expect(again.rows[0].id).toBe(first.rows[0].id);
    const runs = await http()
      .get('/v1/ops/ledger-checks')
      .set(bearer(finance.accessToken))
      .expect(200);
    expect(runs.body.runs.map((r: { business_date: string }) => r.business_date)).toContain(
      '2001-01-01',
    );
  });

  it('a discrepancy opens an item and an alert, and changes no balance', async () => {
    const customer = await signUpActive(http);
    await fund(ctx.owner, customer.accountId!, 700n);
    const client = await ctx.owner.connect();
    try {
      // Rolled back: the projection is corrupted only inside this transaction.
      await client.query('BEGIN');
      const acc = await client.query<{ ledger_account_id: string }>(
        'SELECT ledger_account_id FROM app.payment_accounts WHERE id = $1',
        [customer.accountId],
      );
      const id = acc.rows[0]!.ledger_account_id;
      await client.query(
        'UPDATE ledger.account_balances SET posted_minor = posted_minor + 1 WHERE account_id = $1',
        [id],
      );
      const run = await client.query(`SELECT * FROM app.run_ledger_check('2001-01-02', '2 days')`);
      expect(run.rows[0].status).toBe('FAILED');
      const items = await client.query(
        `SELECT kind, difference_minor::text, status FROM app.reconciliation_items
          WHERE check_run_id = $1 AND ledger_account_id = $2`,
        [run.rows[0].id, id],
      );
      expect(items.rows).toContainEqual({
        kind: 'PROJECTION_MISMATCH',
        difference_minor: '-1',
        status: 'OPEN',
      });
      const alert = await client.query(
        `SELECT 1 FROM app.outbox_events WHERE topic = 'ledger.check_failed' AND dedupe_key = $1`,
        ['ledger-check:2001-01-02'],
      );
      expect(alert.rowCount).toBe(1);
      const bal = await client.query<{ posted_minor: string }>(
        'SELECT posted_minor::text FROM ledger.account_balances WHERE account_id = $1',
        [id],
      );
      expect(bal.rows[0]!.posted_minor).toBe('701');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('audit viewer', () => {
  it('auditors read and export the trail; every reading is itself logged', async () => {
    const events = await http()
      .get('/v1/ops/audit/events')
      .query({ action: 'OPS_REQUEST_APPROVED' })
      .set(bearer(auditor.accessToken))
      .expect(200);
    expect(events.body.events.length).toBeGreaterThan(0);
    expect(
      events.body.events.every((e: { action: string }) => e.action === 'OPS_REQUEST_APPROVED'),
    ).toBe(true);

    const access = await http()
      .get('/v1/ops/audit/access')
      .query({ staff: finance.userId })
      .set(bearer(auditor.accessToken))
      .expect(200);
    expect(
      access.body.entries.every(
        (e: { staff: { staff_user_id: string } }) => e.staff.staff_user_id === finance.userId,
      ),
    ).toBe(true);

    const csv = await http()
      .get('/v1/ops/audit/events/export')
      .query({ actor: finance2.userId })
      .set(bearer(auditor.accessToken))
      .expect(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text.split('\r\n')[0]).toBe(
      'id,at,actor_user_id,actor_name,action,object_type,object_id,correlation_id,details',
    );
    expect(csv.text).toContain(finance2.userId);

    const logged = await ctx.owner.query(
      `SELECT action FROM app.audit_events WHERE actor_user_id = $1
         AND action IN ('OPS_AUDIT_VIEWED', 'OPS_AUDIT_EXPORTED')`,
      [auditor.userId],
    );
    expect(logged.rows.map((r) => r.action).sort()).toEqual([
      'OPS_AUDIT_EXPORTED',
      'OPS_AUDIT_VIEWED',
      'OPS_AUDIT_VIEWED',
    ]);
  });

  it('only auditors read the trail', async () => {
    await http().get('/v1/ops/audit/events').set(bearer(finance.accessToken)).expect(403);
    await http().get('/v1/ops/audit/access/export').set(bearer(support.accessToken)).expect(403);
    const bad = await http()
      .get('/v1/ops/audit/events')
      .query({ action: 'drop table' })
      .set(bearer(auditor.accessToken));
    expect(bad.status).toBe(400);
  });
});

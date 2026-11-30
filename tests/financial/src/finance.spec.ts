import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createPool } from '../../../services/api/src/database/database.module.js';
import { bearer, signUpActive, useApi } from '../../e2e/src/harness.js';
import {
  decide,
  decideCase,
  opsRequest,
  seedStaff,
  type StaffUser,
} from '../../e2e/src/ops-harness.js';
import { balanceOf } from '../../e2e/src/payments-harness.js';

/**
 * Phase 8 part 3 (ADR-0015): pricing rules, suspense and losses, and reconciliation items change
 * only through an approved two-person request, even for a direct SQL attempt with the
 * application role; concurrent approvals move money once.
 */
const { ctx, http } = useApi();
const app = createPool({ databaseUrl: inject('databaseUrl'), databaseRole: 'aurelius_app' });
let finance: StaffUser;
let finance2: StaffUser;
let finance3: StaffUser;

beforeAll(async () => {
  [finance, finance2, finance3] = await Promise.all([
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['FINANCE']),
  ]);
});
afterAll(async () => {
  await app.end();
});

const refused = (sql: string, params: unknown[], pattern: RegExp) =>
  expect(app.query(sql, params)).rejects.toThrow(pattern);

async function takenItem() {
  const res = await http()
    .post('/v1/ops/reconciliation-items')
    .set(bearer(finance.accessToken))
    .send({ currency: 'XAF', difference_minor: '2500', description: 'Écart de règlement' })
    .expect(201);
  const id = res.body.reconciliation_item_id as string;
  await decideCase(http, finance, 'reconciliation', id, 'TAKE').expect(201);
  return id;
}

describe('database guards (application role)', () => {
  it('no pricing rule is added or ended without its approved request', async () => {
    await refused(
      `INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency,
         min_amount_minor, rounding, effective_from, placeholder, justification, prepared_by,
         approved_by, approved_at)
       VALUES ('DIRECT_FEE', 1, 'INTERNAL_TRANSFER', 'CM', 'XAF', 1, 'DOWN', now() + interval '1 day',
               true, 'Direct', 'x', 'y', now())`,
      [],
      /APPROVAL_REQUIRED/,
    );
    await refused(
      // A version still open (other suites may already have ended an earlier one).
      `UPDATE app.tax_rules SET effective_to = now() + interval '1 day'
        WHERE id = (SELECT id FROM app.tax_rules WHERE effective_to IS NULL ORDER BY version LIMIT 1)`,
      [],
      /APPROVAL_REQUIRED/,
    );
    await refused(
      `UPDATE app.fee_rules SET rate_bp = 0 WHERE rule_code = 'FICTIONAL_P2P_FEE'`,
      [],
      /permission denied|PRICING_RULE_IMMUTABLE/,
    );
    // An approved request's rule, but with another rate than the one approved.
    const req = await opsRequest(http, finance, {
      kind: 'FEE_RULE_CHANGE',
      reason: 'Version planifiée',
      action: 'NEW_VERSION',
      rule: {
        rule_code: 'FICTIONAL_GROUP_FEE_TEST',
        operation_type: 'GROUP_CONTRIBUTION',
        country: 'CM',
        currency: 'XAF',
        min_amount_minor: '1',
        max_amount_minor: null,
        fixed_minor: '0',
        rate_bp: 100,
        floor_minor: '0',
        cap_minor: null,
        rounding: 'DOWN',
        effective_from: '2040-01-01T00:00:00.000Z',
        justification: 'Test de garde',
      },
    }).expect(201);
    await ctx.owner.query(
      `UPDATE app.ops_requests SET status = 'APPROVED', decided_by = $2, decided_at = now() WHERE id = $1`,
      [req.body.request_id, finance2.userId],
    );
    await refused(
      `INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
         min_amount_minor, fixed_minor, rate_bp, floor_minor, rounding, effective_from, placeholder,
         justification, prepared_by, approved_by, approved_at, request_id)
       VALUES ('FICTIONAL_GROUP_FEE_TEST', 1, 'GROUP_CONTRIBUTION', 'CM', 'XAF', 'APP', 1, 0, 9999, 0,
               'DOWN', '2040-01-01T00:00:00Z', true, 'Test de garde', $2, $3, now(), $1)`,
      [req.body.request_id, finance.userId, finance2.userId],
      /APPROVAL_REQUIRED: rate_bp/,
    );
  });

  it('suspense and losses accounts never move without an approved request', async () => {
    const { rows } = await ctx.owner.query<{ id: string }>(
      `SELECT ledger.open_account('AURELIUS_SIM', 'XAF', 'SUSPENSE', $1, NULL, true) AS id`,
      [`TEST_SUSPENSE:${randomUUID()}`],
    );
    const bank = await ctx.owner.query<{ id: string }>(
      `SELECT ledger.open_account('AURELIUS_SIM', 'XAF', 'PROTECTED_BANK_ASSET', $1) AS id`,
      [`TEST_BANK:${randomUUID()}`],
    );
    const lines = JSON.stringify([
      { account_id: bank.rows[0]!.id, side: 'DEBIT', amount_minor: '100' },
      { account_id: rows[0]!.id, side: 'CREDIT', amount_minor: '100' },
    ]);
    for (const reference of [`direct-${randomUUID()}`, `adjustment:${randomUUID()}`]) {
      await refused(
        `SELECT ledger.post_transaction($1, 'AURELIUS_SIM', 'XAF', current_date, NULL, $2)`,
        [reference, lines],
        /APPROVAL_REQUIRED/,
      );
    }
  });

  it('a reconciliation item is never resolved, rewritten or forged directly', async () => {
    const id = await takenItem();
    await refused(
      `UPDATE app.reconciliation_items SET status = 'RESOLVED', resolution = 'CLOSED_NO_ADJUSTMENT',
              resolution_request_id = (SELECT id FROM app.ops_requests LIMIT 1), resolved_at = now()
        WHERE id = $1`,
      [id],
      /APPROVAL_REQUIRED/,
    );
    await refused(
      `UPDATE app.reconciliation_items SET difference_minor = 1 WHERE id = $1`,
      [id],
      /permission denied/,
    );
    await refused('DELETE FROM app.reconciliation_items', [], /permission denied/);
    const run = await ctx.owner.query<{ id: string }>(
      `SELECT id FROM app.run_ledger_check('2001-02-01', '2 days')`,
    );
    await refused(
      `INSERT INTO app.reconciliation_items (reference, source, kind, fingerprint, check_run_id,
         currency, difference_minor, description, due_at)
       VALUES ('RC-0000000000', 'DAILY_CHECK', 'TRIAL_BALANCE', 'forged', $1, 'XAF', 1, 'Forgé', now())`,
      [run.rows[0]!.id],
      /APPROVAL_REQUIRED/,
    );
    await refused(
      `INSERT INTO app.ledger_check_runs (business_date, status, findings, started_at)
       VALUES ('2001-02-02', 'PASSED', 0, now())`,
      [],
      /permission denied/,
    );
  });
});

describe('concurrent approvals', () => {
  it('two finance approvals of the same adjustment at once: credited once', async () => {
    const customer = await signUpActive(http);
    const id = await takenItem();
    const req = await opsRequest(http, finance, {
      kind: 'ADJUSTMENT',
      reason: 'Crédit dû selon le relevé',
      reconciliation_item_id: id,
      account_number: customer.accountNumber,
      direction: 'CREDIT',
      counterpart: 'SUSPENSE',
      amount_minor: '2500',
    }).expect(201);
    const before = await balanceOf(http, customer);
    const results = await Promise.all([
      decide(http, finance2, req.body.request_id),
      decide(http, finance3, req.body.request_id),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await balanceOf(http, customer)).available - before.available).toBe(2500n);
    const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
    expect(rows).toEqual([]);
  });
});

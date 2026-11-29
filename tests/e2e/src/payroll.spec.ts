import { describe, expect, it } from 'vitest';
import { generateAccountNumber } from '../../../services/api/src/accounts/account-number.js';
import { bankSettles } from './agents-harness.js';
import { createLocation, grant, linkBusiness } from './business-harness.js';
import { bearer, signUpActive, useApi } from './harness.js';
import { balanceOf } from './payments-harness.js';
import {
  approve,
  approvedBatch,
  authorizeLine,
  createBatch,
  csvOf,
  employees,
  employer,
  fundEmployer,
  HEADER,
  items,
  lineProofs,
  payLine,
  requestFunding,
  upload,
  validate,
  verifyLinePin,
} from './payroll-harness.js';
import { orgBalance } from './refunds-harness.js';

/** Phase 7 part 1 (ADR-0011): employer funding and payroll, from the Business portal. */
const { ctx, http } = useApi();

describe('employer funding (SIMULATED bank)', () => {
  it('credits nothing when announced, and the exact amount once on the signed notice', async () => {
    const e = await employer(http);
    const req = await requestFunding(http, e.owner, e.orgId, '500000');
    expect(req.status).toBe(201);
    expect(req.body).toMatchObject({
      status: 'AWAITING_SETTLEMENT',
      credited: false,
      simulation: true,
      bank_transfer: { simulation: true },
    });
    expect(req.body.bank_transfer.transfer_reference).toMatch(/^FD-[0-9A-Z]{10}$/);
    expect(await orgBalance(http, e.owner, e.orgId)).toBe(0n);

    const ref = req.body.bank_transfer.transfer_reference as string;
    // Another amount: kept, never credited.
    const wrong = await bankSettles(http, ref, '400000');
    expect(wrong.body).toMatchObject({ outcome: 'MISMATCH', funding_request_id: null });
    expect(await orgBalance(http, e.owner, e.orgId)).toBe(0n);

    const notice = { settlementReference: `SIMBANK-FD-${Date.now()}` };
    const ok = await bankSettles(http, ref, '500000', notice);
    expect(ok.body).toMatchObject({ outcome: 'CREDITED', replayed: false, simulation: true });
    const again = await bankSettles(http, ref, '500000', notice);
    expect(again.body).toMatchObject({ outcome: 'CREDITED', replayed: true });
    // A second notice for a settled request is a mismatch: credited once only.
    expect((await bankSettles(http, ref, '500000')).body).toMatchObject({ outcome: 'MISMATCH' });
    expect(await orgBalance(http, e.owner, e.orgId)).toBe(500000n);

    const got = await http()
      .get(`/v1/funding-requests/${req.body.funding_request_id}`)
      .set(bearer(e.owner.businessToken))
      .expect(200);
    expect(got.body).toMatchObject({ status: 'SETTLED', credited: true });
  });

  it('refuses an unsigned notice, and lets only the owner ask for funding', async () => {
    const e = await employer(http);
    const req = await requestFunding(http, e.owner, e.orgId, '1000');
    const bad = await bankSettles(http, req.body.bank_transfer.transfer_reference, '1000', {
      key: Buffer.alloc(32, 1).toString('base64'),
    });
    expect(bad.status).toBe(401);
    expect((await requestFunding(http, e.approver, e.orgId, '1000')).status).toBe(403);
  });
});

describe('payroll batches', () => {
  it('pays each line with the approver PIN: the employee receives the exact net (TC-D12)', async () => {
    const e = await employer(http);
    await fundEmployer(http, e.owner, e.orgId, '400000');
    const [a, b] = await employees(http, 2);
    const aBefore = (await balanceOf(http, a!)).available;

    const batch = await createBatch(http, e.owner, e.orgId);
    expect(batch.status).toBe(201);
    expect(batch.body).toMatchObject({ period: '2026-11', currency: 'XAF', version: null });
    const batchId = batch.body.payroll_batch_id as string;
    const up = await upload(
      http,
      e.owner,
      batchId,
      csvOf([
        ['NOV-001', a!.accountNumber!, '150000'],
        ['NOV-002', b!.accountNumber!, '98000'],
      ]),
    );
    expect(up.status).toBe(201);
    expect(up.body.version).toMatchObject({ version_no: 1, status: 'DRAFT', checked: false });

    const checked = await validate(http, e.owner, batchId);
    expect(checked.status).toBe(200);
    expect(checked.body.version).toMatchObject({
      status: 'VALIDATED',
      error_count: 0,
      total_net_minor: '248000',
      // 100 FICTIONAL fee + 10 FICTIONAL tax per line, paid by the employer.
      total_debit_minor: '248220',
      funds_sufficient: true,
      can_approve: false,
      prepared_by_me: true,
      simulation: true,
    });
    const lines = await items(http, e.owner, batchId);
    expect(lines[0]).toMatchObject({
      line_reference: 'NOV-001',
      net_minor: '150000',
      fee_minor: '100',
      tax_total_minor: '10',
      total_debit_minor: '150110',
      errors: [],
      status: 'PENDING',
    });
    expect(lines[0]!.holder_display_name).toMatch(/^\S+ [A-Z]\.$/);

    const approved = await approve(http, e.approver, batchId, checked.body.version);
    expect(approved.status).toBe(200);
    expect(approved.body.version).toMatchObject({
      status: 'APPROVED',
      approved_by_me: true,
      can_pay: true,
      content_hash: checked.body.version.content_hash,
    });

    const paid = await payLine(http, e.approver, lines[0]!.payroll_item_id);
    expect(paid.status).toBe(201);
    expect(paid.body).toMatchObject({ status: 'PAID', net_minor: '150000', can_pay: false });
    expect((await balanceOf(http, a!)).available).toBe(aBefore + 150000n);
    expect(await orgBalance(http, e.owner, e.orgId)).toBe(400000n - 150110n);

    // The employee sees it as a salary, with the period and the employer, never the fee.
    const activity = await http()
      .get(`/v1/accounts/${a!.accountId}/activity`)
      .set(bearer(a!.accessToken))
      .expect(200);
    const salary = activity.body.items.find((i: { kind: string }) => i.kind === 'SALARY');
    expect(salary).toMatchObject({
      direction: 'IN',
      state: 'COMPLETED',
      amount_minor: '150000',
      salary_period: '2026-11',
      fee_minor: null,
    });
    expect(salary.counterparty.display_name).toContain('Employeur Test');

    const view = await http()
      .get(`/v1/payroll-batches/${batchId}`)
      .set(bearer(e.approver.businessToken))
      .expect(200);
    expect(view.body.version.counts).toMatchObject({ pending: 1, paid: 1 });
    expect(view.body.version.remaining_debit_minor).toBe('98110');
  });

  it('never lets the preparer approve or pay their own version (spec ch. 4)', async () => {
    const e = await employer(http);
    await fundEmployer(http, e.owner, e.orgId, '100000');
    const [a] = await employees(http, 1);
    const batchId = (await createBatch(http, e.owner, e.orgId)).body.payroll_batch_id as string;
    await upload(http, e.owner, batchId, csvOf([['L1', a!.accountNumber!, '10000']]));
    const checked = await validate(http, e.owner, batchId);
    const own = await approve(http, e.owner, batchId, checked.body.version);
    expect(own.status).toBe(403);
    expect(own.body.error.details).toMatchObject({ reason: 'SECOND_APPROVER_REQUIRED' });

    await approve(http, e.approver, batchId, checked.body.version).expect(200);
    const [line] = await items(http, e.owner, batchId);
    expect(line!.can_pay).toBe(false);
    const pin = await verifyLinePin(http, e.owner, line!.payroll_item_id);
    expect(pin.status).toBe(403);
    expect(pin.body.error.details).toMatchObject({ reason: 'SECOND_APPROVER_REQUIRED' });
  });

  it('keeps salaries away from managers and cashiers (TC-D11)', async () => {
    const e = await employer(http);
    const [a] = await employees(http, 1);
    const batchId = (await createBatch(http, e.owner, e.orgId)).body.payroll_batch_id as string;
    await upload(http, e.owner, batchId, csvOf([['L1', a!.accountNumber!, '10000']]));

    const managerUser = await signUpActive(http);
    await grant(http, e.owner, e.orgId, managerUser, 'MANAGER');
    const manager = await linkBusiness(http, managerUser);
    const locationId = await createLocation(http, e.owner, e.orgId);
    const cashierUser = await signUpActive(http);
    await grant(http, e.owner, e.orgId, cashierUser, 'CASHIER', locationId);
    const cashier = await linkBusiness(http, cashierUser);
    const outsider = await linkBusiness(http, await signUpActive(http));

    for (const who of [manager, cashier]) {
      for (const path of [
        `/v1/payroll-batches/${batchId}`,
        `/v1/payroll-batches/${batchId}/items`,
        `/v1/payroll-batches/${batchId}/export`,
        `/v1/organizations/${e.orgId}/payroll-batches`,
      ]) {
        const res = await http().get(path).set(bearer(who.businessToken));
        expect(res.status).toBe(403);
      }
      expect((await createBatch(http, who, e.orgId)).status).toBe(403);
    }
    // Someone outside the organization cannot even learn the batch exists.
    const res = await http()
      .get(`/v1/payroll-batches/${batchId}`)
      .set(bearer(outsider.businessToken));
    expect(res.status).toBe(404);
    // A manager cannot grant payroll roles; and payroll roles never see sales or the balance.
    await grant(
      http,
      manager,
      e.orgId,
      await signUpActive(http),
      'PAYROLL_PREPARER',
      undefined,
      403,
    );
    await http()
      .get(`/v1/organizations/${e.orgId}/balance`)
      .set(bearer(e.approver.businessToken))
      .expect(403);
    await http()
      .get(`/v1/organizations/${e.orgId}/collections`)
      .set(bearer(e.approver.businessToken))
      .expect(403);
    await http()
      .get(`/v1/organizations/${e.orgId}`)
      .set(bearer(e.approver.businessToken))
      .expect(200);
  });

  it('shows every error before anything is paid, and blocks approval', async () => {
    const e = await employer(http);
    const [a, b] = await employees(http, 2);
    await ctx.owner.query("UPDATE app.payment_accounts SET status = 'SUSPENDED' WHERE id = $1", [
      b!.accountId,
    ]);
    // A well-formed number that no account holds.
    const unknownNumber = generateAccountNumber('CM');
    const batchId = (await createBatch(http, e.owner, e.orgId)).body.payroll_batch_id as string;
    await upload(
      http,
      e.owner,
      batchId,
      csvOf([
        ['DUP', a!.accountNumber!, '1000'],
        ['DUP', a!.accountNumber!, '2000'],
        ['INACTIVE', b!.accountNumber!, '1000'],
        ['UNKNOWN', unknownNumber, '1000'],
        ['ORG', e.org.account.account_number, '1000'],
      ]),
    ).expect(201);
    const checked = await validate(http, e.owner, batchId);
    expect(checked.status).toBe(200);
    expect(checked.body.version).toMatchObject({ status: 'DRAFT', error_count: 5 });
    const errors = (await items(http, e.owner, batchId)).map((i) => [i.line_reference, i.errors]);
    expect(errors).toEqual([
      ['DUP', ['DUPLICATE_REFERENCE']],
      ['DUP', ['DUPLICATE_REFERENCE']],
      ['INACTIVE', ['BENEFICIARY_INACTIVE']],
      ['UNKNOWN', ['ACCOUNT_UNKNOWN']],
      ['ORG', ['BENEFICIARY_NOT_PERSON']],
    ]);
    const refused = await approve(http, e.approver, batchId, {
      version_no: 1,
      content_hash: '0'.repeat(64),
    });
    expect(refused.status).toBe(409);
  });

  it('refuses a malformed file with the errors of each line', async () => {
    const e = await employer(http);
    const [a] = await employees(http, 1);
    const batchId = (await createBatch(http, e.owner, e.orgId)).body.payroll_batch_id as string;
    const bad = await upload(
      http,
      e.owner,
      batchId,
      `${HEADER}\nL1,${a!.accountNumber!},12.5,XAF\nL2,${a!.accountNumber!},1000,EUR\n`,
    );
    expect(bad.status).toBe(400);
    expect(bad.body.error.details).toMatchObject({
      file_error: null,
      error_line_count: 2,
      lines: [
        { line: 1, errors: ['AMOUNT_INVALID'] },
        { line: 2, errors: ['CURRENCY_MISMATCH'] },
      ],
    });
    const header = await upload(http, e.owner, batchId, 'nom,montant\nAwa,1000\n');
    expect(header.body.error.details).toMatchObject({ file_error: 'HEADER_INVALID' });
    const json = await http()
      .post(`/v1/payroll-batches/${batchId}/versions`)
      .set(bearer(e.owner.businessToken))
      .set('Idempotency-Key', `k-${Date.now()}-abcdefghij`)
      .send({ csv: 'x' });
    expect(json.status).toBe(400);
    const view = await http()
      .get(`/v1/payroll-batches/${batchId}`)
      .set(bearer(e.owner.businessToken))
      .expect(200);
    expect(view.body.version).toBeNull();
  });

  it('a correction after approval is a new version: the old approval no longer pays (TC-D07)', async () => {
    const e = await employer(http);
    await fundEmployer(http, e.owner, e.orgId, '100000');
    const [a] = await employees(http, 1);
    const { batchId, items: v1 } = await approvedBatch(http, e, [
      ['L1', a!.accountNumber!, '10000'],
    ]);
    const proofs = await lineProofs(http, e.approver, v1[0]!.payroll_item_id);

    await upload(http, e.owner, batchId, csvOf([['L1', a!.accountNumber!, '12000']])).expect(201);
    // The proof made for version 1 no longer pays anything.
    const stale = await authorizeLine(http, e.approver, v1[0]!.payroll_item_id, proofs);
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toMatchObject({ status: 'SUPERSEDED' });

    const checked = await validate(http, e.owner, batchId);
    expect(checked.body.version).toMatchObject({ version_no: 2, status: 'VALIDATED' });
    // Approving version 1's hash or number does not approve version 2.
    const old = await approve(http, e.approver, batchId, {
      version_no: 1,
      content_hash: checked.body.version.content_hash,
    });
    expect(old.status).toBe(409);
    expect(old.body.error.code).toBe('QUOTE_CHANGED');
    const wrongHash = await approve(http, e.approver, batchId, {
      version_no: 2,
      content_hash: 'a'.repeat(64),
    });
    expect(wrongHash.body.error.code).toBe('QUOTE_CHANGED');
    await approve(http, e.approver, batchId, checked.body.version).expect(200);
    const [line] = await items(http, e.approver, batchId);
    expect((await payLine(http, e.approver, line!.payroll_item_id)).body).toMatchObject({
      status: 'PAID',
      net_minor: '12000',
    });
    // Version 1 stays readable, superseded and unpaid.
    const old1 = await items(http, e.approver, batchId, 1);
    expect(old1[0]).toMatchObject({ status: 'PENDING', can_pay: false });
  });

  it('re-running a partly paid payroll never pays a line twice (TC-D06)', async () => {
    const e = await employer(http);
    await fundEmployer(http, e.owner, e.orgId, '60000');
    const [a, b] = await employees(http, 2);
    const lines: Array<[string, string, string]> = [
      ['NOV-A', a!.accountNumber!, '50000'],
      ['NOV-B', b!.accountNumber!, '50000'],
    ];
    const { batchId, items: v1 } = await approvedBatch(http, e, lines);
    expect((await payLine(http, e.approver, v1[0]!.payroll_item_id)).status).toBe(201);
    // Not enough left for the second line: refused, the line stays to pay.
    const short = await payLine(http, e.approver, v1[1]!.payroll_item_id);
    expect(short.status).toBe(422);
    expect(short.body.error.code).toBe('INSUFFICIENT_FUNDS');
    // The paid line cannot be paid again.
    const twice = await verifyLinePin(http, e.approver, v1[0]!.payroll_item_id);
    expect(twice.status).toBe(409);
    expect(twice.body.error.details).toMatchObject({ reason: 'ALREADY_PAID' });

    await fundEmployer(http, e.owner, e.orgId, '60000');
    // The same file again: the paid line is skipped, only the other one remains to pay.
    await upload(http, e.owner, batchId, csvOf(lines)).expect(201);
    const checked = await validate(http, e.owner, batchId);
    expect(checked.body.version).toMatchObject({
      status: 'VALIDATED',
      payable_count: 1,
      total_net_minor: '50000',
    });
    const v2 = await items(http, e.owner, batchId);
    expect(v2.map((i) => i.status)).toEqual(['SKIPPED', 'PENDING']);
    await approve(http, e.approver, batchId, checked.body.version).expect(200);
    expect((await verifyLinePin(http, e.approver, v2[0]!.payroll_item_id)).status).toBe(409);
    expect((await payLine(http, e.approver, v2[1]!.payroll_item_id)).status).toBe(201);

    // The same reference with another amount is an error: a regularization uses its own reference.
    await upload(http, e.owner, batchId, csvOf([['NOV-A', a!.accountNumber!, '55000']])).expect(
      201,
    );
    const again = await validate(http, e.owner, batchId);
    expect(again.body.version).toMatchObject({ status: 'DRAFT', error_count: 1 });
    expect((await items(http, e.owner, batchId))[0]!.errors).toEqual(['REFERENCE_ALREADY_PAID']);

    const paid = await ctx.owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.payroll_items WHERE batch_id = $1 AND status = 'PAID'`,
      [batchId],
    );
    expect(paid.rows[0]!.n).toBe(2);
    expect((await balanceOf(http, a!)).available).toBe(50000n);
  });

  it('refuses a line whose employee account closed after approval, with its reason', async () => {
    const e = await employer(http);
    await fundEmployer(http, e.owner, e.orgId, '100000');
    const [a] = await employees(http, 1);
    const { batchId, items: v1 } = await approvedBatch(http, e, [
      ['L1', a!.accountNumber!, '10000'],
    ]);
    await ctx.owner.query("UPDATE app.payment_accounts SET status = 'SUSPENDED' WHERE id = $1", [
      a!.accountId,
    ]);
    const res = await payLine(http, e.approver, v1[0]!.payroll_item_id);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('BENEFICIARY_UNAVAILABLE');
    const [line] = await items(http, e.approver, batchId);
    expect(line).toMatchObject({ status: 'FAILED', status_reason: 'BENEFICIARY_UNAVAILABLE' });
    expect(await orgBalance(http, e.owner, e.orgId)).toBe(100000n);
  });

  it('exports the results as CSV and offers the template', async () => {
    const e = await employer(http);
    const [a] = await employees(http, 1);
    const batchId = (await createBatch(http, e.owner, e.orgId)).body.payroll_batch_id as string;
    await upload(http, e.owner, batchId, csvOf([['L1', a!.accountNumber!, '10000']])).expect(201);
    const csv = await http()
      .get(`/v1/payroll-batches/${batchId}/export`)
      .set(bearer(e.approver.businessToken))
      .expect(200);
    expect(csv.headers['content-type']).toMatch(/^text\/csv/);
    expect(csv.headers['content-disposition']).toContain('paie-2026-11-v1.csv');
    const rows = csv.text.trim().split('\r\n');
    expect(rows[0]).toBe(
      '"ligne","reference_ligne","numero_aurelius","titulaire","montant","devise","frais","taxes","total_debite","statut","motif_statut","erreurs","paye_le"',
    );
    expect(rows[1]).toContain(`"L1","${a!.accountNumber}"`);
    const template = await http()
      .get('/v1/payroll-template')
      .set(bearer(e.owner.businessToken))
      .expect(200);
    expect(template.text).toBe(`${HEADER},motif\r\n`);
  });
});

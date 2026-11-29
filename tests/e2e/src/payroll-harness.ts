import { expect } from 'vitest';
import { bankSettles } from './agents-harness.js';
import { createOrg, grant, linkBusiness, type BusinessUser } from './business-harness.js';
import { bearer, GOOD_PIN, type Http, signUpActive, type SignedUpUser } from './harness.js';
import { idem } from './payments-harness.js';

export const HEADER = 'reference_ligne,numero_aurelius,montant,devise';

/** An employer: the owner prepares, a payroll approver approves and pays (two people). */
export async function employer(http: Http, name = 'Employeur Test SARL') {
  const owner = await linkBusiness(http, await signUpActive(http));
  const org = await createOrg(http, owner, name);
  const approverUser = await signUpActive(http);
  await grant(http, owner, org.organization_id, approverUser, 'PAYROLL_APPROVER');
  const approver = await linkBusiness(http, approverUser);
  return { owner, approver, org, orgId: org.organization_id };
}

export async function employees(http: Http, n: number): Promise<SignedUpUser[]> {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await signUpActive(http));
  return out;
}

export function requestFunding(http: Http, user: BusinessUser, orgId: string, amount: string) {
  return http()
    .post(`/v1/organizations/${orgId}/funding-requests`)
    .set(bearer(user.businessToken))
    .set(idem())
    .send({ amount_minor: amount });
}

/** The employer's account funded by a SIMULATED bank transfer. */
export async function fundEmployer(http: Http, user: BusinessUser, orgId: string, amount: string) {
  const req = await requestFunding(http, user, orgId, amount);
  expect(req.status).toBe(201);
  const settled = await bankSettles(http, req.body.bank_transfer.transfer_reference, amount);
  expect(settled.body).toMatchObject({ outcome: 'CREDITED' });
  return req.body.funding_request_id as string;
}

export function createBatch(http: Http, user: BusinessUser, orgId: string, period = '2026-11') {
  return http()
    .post('/v1/payroll-batches')
    .set(bearer(user.businessToken))
    .set(idem())
    .send({ organization_id: orgId, period });
}

export function csvOf(lines: Array<[string, string, string] | [string, string, string, string]>) {
  return `${HEADER}\n${lines.map(([ref, number, amount, currency]) => `${ref},${number},${amount},${currency ?? 'XAF'}`).join('\n')}\n`;
}

export function upload(http: Http, user: BusinessUser, batchId: string, csv: string) {
  return http()
    .post(`/v1/payroll-batches/${batchId}/versions`)
    .set(bearer(user.businessToken))
    .set(idem())
    .set('Content-Type', 'text/csv')
    .send(csv);
}

export function validate(http: Http, user: BusinessUser, batchId: string) {
  return http().post(`/v1/payroll-batches/${batchId}/validate`).set(bearer(user.businessToken));
}

export function approve(
  http: Http,
  user: BusinessUser,
  batchId: string,
  version: { version_no: number; content_hash: string },
) {
  return http()
    .post(`/v1/payroll-batches/${batchId}/approve`)
    .set(bearer(user.businessToken))
    .send({ version_no: version.version_no, content_hash: version.content_hash });
}

export async function items(http: Http, user: BusinessUser, batchId: string, version?: number) {
  const res = await http()
    .get(`/v1/payroll-batches/${batchId}/items${version ? `?version=${version}` : ''}`)
    .set(bearer(user.businessToken))
    .expect(200);
  return res.body.items as Array<Record<string, unknown> & { payroll_item_id: string }>;
}

/** Create, upload, check (no errors) and approve: returns the batch id and its items. */
export async function approvedBatch(
  http: Http,
  e: { owner: BusinessUser; approver: BusinessUser; orgId: string },
  lines: Array<[string, string, string]>,
  period = '2026-11',
) {
  const batch = await createBatch(http, e.owner, e.orgId, period);
  expect(batch.status).toBe(201);
  const batchId = batch.body.payroll_batch_id as string;
  expect((await upload(http, e.owner, batchId, csvOf(lines))).status).toBe(201);
  const checked = await validate(http, e.owner, batchId);
  expect(checked.status).toBe(200);
  expect(checked.body.version).toMatchObject({ status: 'VALIDATED', error_count: 0 });
  const approved = await approve(http, e.approver, batchId, checked.body.version);
  expect(approved.status).toBe(200);
  return { batchId, items: await items(http, e.approver, batchId) };
}

export function verifyLinePin(http: Http, user: BusinessUser, itemId: string, pin = GOOD_PIN) {
  return http()
    .post(`/v1/payroll-items/${itemId}/pin-verifications`)
    .set(bearer(user.businessToken))
    .send({ pin });
}

/** The payer's PIN, then the passkey of the payer's portal session, for one line. */
export async function lineProofs(http: Http, user: BusinessUser, itemId: string) {
  const res = await verifyLinePin(http, user, itemId);
  expect(res.status).toBe(201);
  return {
    item_hash: res.body.item_hash as string,
    challenge_id: res.body.challenge_id as string,
    pin_verification_token: res.body.pin_verification_token as string,
    device_assertion: user.businessAuthenticator.assert(res.body.options),
  };
}

export function authorizeLine(http: Http, user: BusinessUser, itemId: string, body: object) {
  return http()
    .post(`/v1/payroll-items/${itemId}/authorizations`)
    .set(bearer(user.businessToken))
    .set(idem())
    .send(body);
}

export async function payLine(http: Http, user: BusinessUser, itemId: string) {
  return authorizeLine(http, user, itemId, await lineProofs(http, user, itemId));
}

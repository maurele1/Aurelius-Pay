import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import OrganizationPage from '../../app/organizations/[id]/page';
import PayrollPage from '../../app/organizations/[id]/payroll/page';
import { formatMinor } from '../api/client';
import { en } from '../i18n/en';
import { fr } from '../i18n/fr';
import { errorReply, fakeApi, fakePasskey, renderPage, signIn, tokens } from './fake';
import { params } from './setup';

const ORG = '11111111-1111-4111-8111-111111111111';
const BATCH = '66666666-6666-4666-8666-666666666666';
const ITEM = '77777777-7777-4777-8777-777777777777';
type Role = 'OWNER' | 'MANAGER' | 'CASHIER' | 'PAYROLL_PREPARER' | 'PAYROLL_APPROVER';

const org = (role: Role) => ({
  organization_id: ORG,
  legal_name: 'Employeur Test SARL',
  trade_name: null,
  registration_number: 'RC/DLA/2',
  country: 'CM',
  address: 'Bonanjo',
  status: 'ACTIVE',
  kyb_status: 'VERIFIED',
  kyb_simulation: true,
  account: null,
  activated_at: '2026-11-29T10:00:00Z',
  created_at: '2026-11-29T10:00:00Z',
  my_role: role,
});

const version = (patch: Record<string, unknown> = {}) => ({
  version_no: 1,
  status: 'VALIDATED',
  line_count: 1,
  checked: true,
  error_count: 0,
  payable_count: 1,
  counts: { pending: 1, skipped: 0, paid: 0, failed: 0, with_errors: 0 },
  total_net_minor: '150000',
  total_debit_minor: '150110',
  remaining_debit_minor: '150110',
  funds_sufficient: true,
  content_hash: 'c'.repeat(64),
  prepared_by_me: false,
  approved_by_me: false,
  can_approve: true,
  can_pay: false,
  approved_at: null,
  payable_until: null,
  simulation: true,
  ...patch,
});
const batch = (v: ReturnType<typeof version> | null) => ({
  payroll_batch_id: BATCH,
  organization_id: ORG,
  period: '2026-11',
  currency: 'XAF',
  label: null,
  created_at: '2026-11-29T10:00:00Z',
  version: v,
});
const item = (patch: Record<string, unknown> = {}) => ({
  payroll_item_id: ITEM,
  line_no: 1,
  line_reference: 'NOV-001',
  account_number: 'APCM1234567890123480',
  holder_display_name: 'Awa N.',
  currency: 'XAF',
  net_minor: '150000',
  fee_minor: '100',
  tax_total_minor: '10',
  taxes: [],
  total_debit_minor: '150110',
  adjustment_reason: null,
  errors: [],
  status: 'PENDING',
  status_reason: null,
  can_pay: false,
  paid_at: null,
  version_no: 1,
  simulation: true,
  ...patch,
});
const funding = (patch: Record<string, unknown> = {}) => ({
  funding_request_id: '99999999-9999-4999-8999-999999999999',
  organization_id: ORG,
  currency: 'XAF',
  amount_minor: '400000',
  status: 'AWAITING_SETTLEMENT',
  bank_transfer: {
    transfer_reference: 'FD-7K2M9Q',
    beneficiary: 'AURELIUS PAY (SIMULATION)',
    simulation: true,
  },
  credited: false,
  settled_at: null,
  created_at: '2026-11-29T10:00:00Z',
  simulation: true,
  ...patch,
});

function routes(role: Role, extra: Record<string, (body: unknown) => unknown> = {}) {
  return {
    'POST /auth/passkeys/login': () => tokens(),
    [`GET /organizations/${ORG}`]: () => ({ status: 200, body: org(role) }),
    [`GET /organizations/${ORG}/funding-requests`]: () => ({
      status: 200,
      body: { funding_requests: [] },
    }),
    [`GET /organizations/${ORG}/payroll-batches`]: () => ({
      status: 200,
      body: { payroll_batches: [batch(version())] },
    }),
    [`GET /payroll-batches/${BATCH}`]: () => ({ status: 200, body: batch(version()) }),
    [`GET /payroll-batches/${BATCH}/items`]: () => ({
      status: 200,
      body: { version_no: 1, items: [item()] },
    }),
    ...extra,
  } as Parameters<typeof fakeApi>[0];
}

async function open(role: Role, extra: Record<string, (body: unknown) => unknown> = {}) {
  const fake = fakeApi(routes(role, extra));
  const passkey = fakePasskey();
  await signIn(fake.api);
  params.id = ORG;
  renderPage(<PayrollPage />, fake.api, { passkey });
  return { ...fake, passkey };
}

describe('organization page by role', () => {
  it('a payroll role sees the payroll link, never the sales side', async () => {
    const { api, calls } = fakeApi(routes('PAYROLL_APPROVER'));
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api);
    expect(await screen.findByTestId('payroll-link')).toHaveProperty(
      'href',
      expect.stringContaining(`/organizations/${ORG}/payroll`),
    );
    expect(screen.queryByTestId('till')).toBeNull();
    expect(screen.queryByText(fr.org.locations)).toBeNull();
    expect(calls.some((c) => /\/(locations|balance|invoices|collections)/.test(c.key))).toBe(false);
  });

  it('a manager never sees a salary (TC-D11)', async () => {
    const { api, calls } = fakeApi({
      ...routes('MANAGER'),
      [`GET /organizations/${ORG}/locations`]: () => ({ status: 200, body: { locations: [] } }),
      [`GET /organizations/${ORG}/memberships`]: () => ({ status: 200, body: { members: [] } }),
    });
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api);
    expect(await screen.findByText(fr.org.locations)).toBeTruthy();
    expect(screen.queryByTestId('payroll-link')).toBeNull();
    params.id = ORG;
    renderPage(<PayrollPage />, api);
    expect(await screen.findByText(fr.payroll.notAllowed)).toBeTruthy();
    expect(calls.some((c) => c.key.includes('payroll') || c.key.includes('funding'))).toBe(false);
  });

  it('an owner can give the payroll roles', async () => {
    const { api } = fakeApi({
      ...routes('OWNER'),
      [`GET /organizations/${ORG}/locations`]: () => ({ status: 200, body: { locations: [] } }),
      [`GET /organizations/${ORG}/memberships`]: () => ({ status: 200, body: { members: [] } }),
      [`GET /organizations/${ORG}/balance`]: () => errorReply('PERMISSION_DENIED', 403),
    });
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api);
    expect(await screen.findByRole('option', { name: fr.roles.PAYROLL_PREPARER })).toBeTruthy();
    expect(screen.getByRole('option', { name: fr.roles.PAYROLL_APPROVER })).toBeTruthy();
  });
});

describe('employer funding', () => {
  it('gives the FD reference and says nothing is credited until the bank confirms', async () => {
    const list = [funding()];
    const { calls } = await open('OWNER', {
      [`GET /organizations/${ORG}/funding-requests`]: () => ({
        status: 200,
        body: { funding_requests: list },
      }),
      [`POST /organizations/${ORG}/funding-requests`]: () => ({ status: 201, body: funding() }),
    });
    fireEvent.change(await screen.findByLabelText(fr.payroll.funding.amount), {
      target: { value: '400 000' },
    });
    // The amount is read in the organization's currency, known once its country is loaded.
    await waitFor(() =>
      expect(screen.getByTestId('funding-request')).toHaveProperty('disabled', false),
    );
    fireEvent.click(screen.getByTestId('funding-request'));
    await waitFor(() =>
      expect(calls.some((c) => c.key.startsWith('POST /organizations'))).toBe(true),
    );
    const post = calls.find((c) => c.key === `POST /organizations/${ORG}/funding-requests`)!;
    expect(post.body).toEqual({ amount_minor: '400000' });
    expect(post.headers['Idempotency-Key']).toBeTruthy();
    const row = (await screen.findByTestId('funding-requests')).textContent;
    expect(row).toContain('FD-7K2M9Q');
    expect(row).toContain('rien n’est encore crédité');
    expect(row).toContain(fr.payroll.simulatedBank);
  });

  it('is for the owner only', async () => {
    await open('PAYROLL_PREPARER');
    expect(await screen.findByTestId('payroll-batches')).toBeTruthy();
    expect(screen.queryByTestId('funding')).toBeNull();
  });
});

describe('payroll batches', () => {
  it('a preparer creates a batch and uploads the file as text/csv', async () => {
    const csv =
      'reference_ligne,numero_aurelius,montant,devise\nNOV-001,APCM1234567890123480,150000,XAF\n';
    let created = false;
    const { calls } = await open('PAYROLL_PREPARER', {
      [`GET /organizations/${ORG}/payroll-batches`]: () => ({
        status: 200,
        body: { payroll_batches: created ? [batch(null)] : [] },
      }),
      'POST /payroll-batches': () => {
        created = true;
        return { status: 201, body: batch(null) };
      },
      [`GET /payroll-batches/${BATCH}`]: () => ({ status: 200, body: batch(null) }),
      [`GET /payroll-batches/${BATCH}/items`]: () => ({
        status: 200,
        body: { version_no: null, items: [] },
      }),
      [`POST /payroll-batches/${BATCH}/versions`]: () => ({
        status: 201,
        body: batch(version({ status: 'DRAFT', checked: false })),
      }),
    });
    fireEvent.change(await screen.findByLabelText(fr.payroll.batches.period), {
      target: { value: '2026-13' },
    });
    fireEvent.click(screen.getByTestId('batch-create'));
    expect(await screen.findByText(fr.payroll.batches.periodInvalid)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(fr.payroll.batches.period), {
      target: { value: '2026-11' },
    });
    fireEvent.click(screen.getByTestId('batch-create'));
    const file = await screen.findByTestId('payroll-file');
    const create = calls.find((c) => c.key === 'POST /payroll-batches')!;
    expect(create.body).toEqual({ organization_id: ORG, period: '2026-11' });
    expect(create.headers['Idempotency-Key']).toBeTruthy();

    fireEvent.change(file, {
      target: { files: [new File([csv], 'paie.csv', { type: 'text/csv' })] },
    });
    await waitFor(() => expect(calls.some((c) => c.key.endsWith('/versions'))).toBe(true));
    const up = calls.find((c) => c.key.endsWith('/versions'))!;
    expect(up.headers['Content-Type']).toBe('text/csv');
    expect(up.headers['Idempotency-Key']).toBeTruthy();
    expect(up.body).toBe(csv);
  });

  it('shows every error of a refused file, line by line', async () => {
    await open('PAYROLL_PREPARER', {
      [`POST /payroll-batches/${BATCH}/versions`]: () => ({
        status: 400,
        body: {
          error: {
            code: 'VALIDATION_FAILED',
            message: 'x',
            details: {
              file_error: null,
              error_line_count: 2,
              lines: [
                { line: 1, errors: ['AMOUNT_INVALID'] },
                { line: 2, errors: ['CURRENCY_MISMATCH', 'REFERENCE_INVALID'] },
              ],
            },
          },
        },
      }),
    });
    fireEvent.click(await screen.findByTestId(`batch-${BATCH}`));
    fireEvent.change(await screen.findByTestId('payroll-file'), {
      target: { files: [new File(['x'], 'paie.csv', { type: 'text/csv' })] },
    });
    const box = (await screen.findByTestId('file-errors')).textContent;
    expect(box).toContain(fr.payroll.upload.refused);
    expect(box).toContain(`Ligne 1 : ${fr.payroll.lineErrors.AMOUNT_INVALID}`);
    expect(box).toContain(
      `${fr.payroll.lineErrors.CURRENCY_MISMATCH} · ${fr.payroll.lineErrors.REFERENCE_INVALID}`,
    );
  });

  it('shows the checked errors and offers no approval', async () => {
    await open('PAYROLL_APPROVER', {
      [`GET /payroll-batches/${BATCH}`]: () => ({
        status: 200,
        body: batch(
          version({ status: 'DRAFT', error_count: 1, can_approve: false, content_hash: null }),
        ),
      }),
      [`GET /payroll-batches/${BATCH}/items`]: () => ({
        status: 200,
        body: { version_no: 1, items: [item({ errors: ['ACCOUNT_UNKNOWN'], fee_minor: null })] },
      }),
    });
    fireEvent.click(await screen.findByTestId(`batch-${BATCH}`));
    expect(await screen.findByText(fr.payroll.lineErrors.ACCOUNT_UNKNOWN)).toBeTruthy();
    expect(screen.queryByTestId('payroll-approve')).toBeNull();
    expect(screen.queryByTestId('payroll-validate')).toBeNull();
  });

  it('an approver approves exactly the version shown: its number and content hash', async () => {
    const { calls } = await open('PAYROLL_APPROVER', {
      [`POST /payroll-batches/${BATCH}/approve`]: () => ({
        status: 200,
        body: batch(version({ status: 'APPROVED', can_approve: false, can_pay: true })),
      }),
    });
    fireEvent.click(await screen.findByTestId(`batch-${BATCH}`));
    expect((await screen.findByTestId('total-debit')).textContent).toContain(
      formatMinor('150110', 'XAF', 'fr'),
    );
    expect(screen.getByText(fr.payroll.simulatedPricing)).toBeTruthy();
    fireEvent.click(screen.getByTestId('payroll-approve'));
    await waitFor(() => expect(calls.some((c) => c.key.endsWith('/approve'))).toBe(true));
    expect(calls.find((c) => c.key.endsWith('/approve'))!.body).toEqual({
      version_no: 1,
      content_hash: 'c'.repeat(64),
    });
  });

  it('the preparer is told another person must approve', async () => {
    await open('OWNER', {
      [`GET /payroll-batches/${BATCH}`]: () => ({
        status: 200,
        body: batch(version({ prepared_by_me: true, can_approve: false })),
      }),
    });
    fireEvent.click(await screen.findByTestId(`batch-${BATCH}`));
    expect(await screen.findByText(fr.payroll.version.otherApprover)).toBeTruthy();
    expect(screen.queryByTestId('payroll-approve')).toBeNull();
  });
});

describe('paying a line', () => {
  const proof = {
    status: 201,
    body: {
      payroll_item_id: ITEM,
      item_hash: 'd'.repeat(64),
      challenge_id: '88888888-8888-4888-8888-888888888888',
      pin_verification_token: 'pvt_x',
      expires_at: '2026-11-29T10:02:00Z',
      options: { challenge: 'p' },
    },
  };
  const approved = () => batch(version({ status: 'APPROVED', can_approve: false, can_pay: true }));

  it('asks for the approver PIN then the passkey, and never sends the PIN with the payment', async () => {
    let paid = false;
    const { calls, passkey } = await open('PAYROLL_APPROVER', {
      [`GET /payroll-batches/${BATCH}`]: () => ({ status: 200, body: approved() }),
      [`GET /payroll-batches/${BATCH}/items`]: () => ({
        status: 200,
        body: {
          version_no: 1,
          items: [
            paid
              ? item({ status: 'PAID', paid_at: '2026-11-29T10:01:00Z' })
              : item({ can_pay: true }),
          ],
        },
      }),
      [`POST /payroll-items/${ITEM}/pin-verifications`]: () => proof,
      [`POST /payroll-items/${ITEM}/authorizations`]: () => {
        paid = true;
        return { status: 201, body: item({ status: 'PAID' }) };
      },
    });
    fireEvent.click(await screen.findByTestId(`batch-${BATCH}`));
    fireEvent.change(await screen.findByLabelText(fr.payroll.pin), { target: { value: '483920' } });
    fireEvent.click(screen.getByTestId('pay-NOV-001'));
    await waitFor(() =>
      expect(screen.getByTestId('line-NOV-001').textContent).toContain(
        fr.payroll.lines.statuses.PAID,
      ),
    );
    expect(passkey.get).toHaveBeenCalledWith({ challenge: 'p' });
    expect(calls.find((c) => c.key.endsWith('/pin-verifications'))!.body).toEqual({
      pin: '483920',
    });
    const auth = calls.find((c) => c.key.endsWith('/authorizations'))!;
    expect(auth.headers['Idempotency-Key']).toBeTruthy();
    expect(JSON.stringify(auth.body)).not.toContain('483920');
    expect(auth.body).toMatchObject({
      item_hash: 'd'.repeat(64),
      challenge_id: proof.body.challenge_id,
    });
  });

  it('says why a payment is refused, in English too', async () => {
    await open('PAYROLL_APPROVER', {
      [`GET /payroll-batches/${BATCH}`]: () => ({ status: 200, body: approved() }),
      [`GET /payroll-batches/${BATCH}/items`]: () => ({
        status: 200,
        body: { version_no: 1, items: [item({ can_pay: true })] },
      }),
      [`POST /payroll-items/${ITEM}/pin-verifications`]: () => proof,
      [`POST /payroll-items/${ITEM}/authorizations`]: () => errorReply('INSUFFICIENT_FUNDS', 422),
    });
    fireEvent.click(await screen.findByTestId(`batch-${BATCH}`));
    fireEvent.change(await screen.findByLabelText(fr.payroll.pin), { target: { value: '12' } });
    fireEvent.click(screen.getByTestId('pay-NOV-001'));
    expect(await screen.findByText(fr.payroll.pinFormat)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(fr.payroll.pin), { target: { value: '483920' } });
    fireEvent.click(screen.getByTestId('pay-NOV-001'));
    expect(await screen.findByText(fr.payroll.insufficient)).toBeTruthy();
    // The PIN field is empty again whatever the answer.
    expect(screen.getByLabelText(fr.payroll.pin)).toHaveProperty('value', '');
    expect(en.payroll.insufficient).toMatch(/enough funds/);
  });

  it('offers the results export and the template', async () => {
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    const { calls } = await open('PAYROLL_APPROVER', {
      [`GET /payroll-batches/${BATCH}/export`]: () => ({ status: 200, text: '"1","NOV-001"\r\n' }),
      'GET /payroll-template': () => ({ status: 200, text: 'reference_ligne\r\n' }),
    });
    fireEvent.click(await screen.findByTestId('payroll-template'));
    fireEvent.click(await screen.findByTestId(`batch-${BATCH}`));
    fireEvent.click(await screen.findByTestId('payroll-export'));
    await waitFor(() => expect(calls.some((c) => c.key.endsWith('/export'))).toBe(true));
    expect(calls.some((c) => c.key === 'GET /payroll-template')).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(saved).toEqual(['modele-paie.csv', 'paie-2026-11-v1.csv']));
    click.mockRestore();
  });
});

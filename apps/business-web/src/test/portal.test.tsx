import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import LinkPage from '../../app/link/page';
import OrganizationPage from '../../app/organizations/[id]/page';
import OrganizationsPage from '../../app/organizations/page';
import LoginPage from '../../app/page';
import { formatMinor } from '../api/client';
import { en } from '../i18n/en';
import { fr } from '../i18n/fr';
import { keysOf } from '../i18n';
import { errorReply, fakeApi, fakePasskey, renderPage, signIn, tokens } from './fake';
import { params, router } from './setup';

const ORG = '11111111-1111-4111-8111-111111111111';
const LOC = '22222222-2222-4222-8222-222222222222';

const org = (role: 'OWNER' | 'MANAGER' | 'CASHIER') => ({
  organization_id: ORG,
  legal_name: 'Boutique Test SARL',
  trade_name: null,
  registration_number: 'RC/DLA/1',
  country: 'CM',
  address: 'Akwa',
  status: 'ACTIVE',
  kyb_status: 'VERIFIED',
  kyb_simulation: true,
  account:
    role === 'CASHIER'
      ? null
      : {
          account_id: 'a',
          account_number: 'APCM1234567890123480',
          account_number_display: 'APCM 1234 5678 9012 3480',
          currency: 'XAF',
        },
  activated_at: '2026-11-29T10:00:00Z',
  created_at: '2026-11-29T10:00:00Z',
  my_role: role,
});
const location = {
  location_id: LOC,
  name: 'Akwa',
  address: 'Bd de la Liberté',
  city: 'Douala',
  services: ['SALES'],
  status: 'ACTIVE',
  created_at: '2026-11-29T10:00:00Z',
  closed_at: null,
  qr_uri: `aurelius:pay?v=1&loc=${LOC}`,
};
const LINK = `pl1_${'A'.repeat(22)}.${'b'.repeat(43)}`;
const sale = (patch: Record<string, unknown> = {}) => ({
  invoice_id: '33333333-3333-4333-8333-333333333333',
  kind: 'SALE',
  category: 'SALE',
  reference: 'S-ABC123',
  label: 'Vente comptoir',
  location_id: LOC,
  till_id: null,
  currency: 'XAF',
  amount_minor: '5000',
  paid_minor: '0',
  remaining_minor: '5000',
  allow_partial: false,
  status: 'OPEN',
  payable: true,
  expires_at: '2026-11-29T10:15:00Z',
  created_at: '2026-11-29T10:00:00Z',
  private_details: null,
  payments: [],
  ...patch,
});

function orgRoutes(role: 'OWNER' | 'MANAGER' | 'CASHIER') {
  return {
    'POST /auth/passkeys/login': () => tokens(),
    [`GET /organizations/${ORG}`]: () => ({ status: 200, body: org(role) }),
    [`GET /organizations/${ORG}/balance`]: () => ({
      status: 200,
      body: {
        account_id: 'a',
        currency: 'XAF',
        posted_minor: '150000',
        held_minor: '0',
        available_minor: '150000',
      },
    }),
    [`GET /organizations/${ORG}/locations`]: () => ({
      status: 200,
      body: { locations: [location] },
    }),
    [`GET /organizations/${ORG}/locations/${LOC}/tills`]: () => ({
      status: 200,
      body: { tills: [] },
    }),
    [`GET /organizations/${ORG}/invoices?location_id=${LOC}`]: () => ({
      status: 200,
      body: {
        invoices: [
          sale(),
          sale({
            invoice_id: '44444444-4444-4444-8444-444444444444',
            reference: 'S-PAID01',
            status: 'PAID',
            paid_minor: '5000',
            remaining_minor: '0',
            payable: false,
          }),
        ],
      },
    }),
    [`GET /organizations/${ORG}/collections?location_id=${LOC}`]: () => ({
      status: 200,
      body: {
        collections: [
          {
            payment_reference: '55555555-5555-4555-8555-555555555555',
            operation_type: 'MERCHANT_PAYMENT',
            currency: 'XAF',
            amount_minor: '5000',
            completed_at: '2026-11-29T10:05:00Z',
            location_id: LOC,
            invoice_id: '44444444-4444-4444-8444-444444444444',
            invoice_reference: 'S-PAID01',
            payer: { display_name: 'Awa N.', account_number_masked: 'APCM •••• 2314' },
            biller_confirmation: 'NOT_REQUIRED',
            refunded_minor: '0',
          },
        ],
      },
    }),
    [`GET /organizations/${ORG}/refund-orders`]: () => ({ status: 200, body: { refunds: [] } }),
    [`GET /organizations/${ORG}/memberships`]: () => ({
      status: 200,
      body: {
        members: [
          {
            membership_id: 'm1',
            display_name: 'Test U.',
            role: 'OWNER',
            location_id: null,
            granted_at: '2026-11-29T10:00:00Z',
            revoked_at: null,
            is_me: true,
          },
        ],
      },
    }),
  };
}

describe('texts', () => {
  it('exist in French and English with the same keys', () => {
    expect(keysOf(en).sort()).toEqual(keysOf(fr).sort());
  });

  it('format amounts from integer strings, never floats', () => {
    expect(formatMinor('1234567', 'XAF', 'en')).toBe('1,234,567 FCFA');
    expect(formatMinor('9007199254740993', 'XAF', 'en')).toBe('9,007,199,254,740,993 FCFA');
    // Other currencies take their ISO decimals, still without a float (ADR-0026).
    expect(formatMinor('123456', 'EUR', 'en')).toBe('1,234.56 EUR');
    expect(formatMinor('5', 'EUR', 'fr')).toBe('0,05 EUR');
  });
});

describe('sign-in', () => {
  it('uses the passkey of this computer, then opens the organizations', async () => {
    const { api } = fakeApi({
      'POST /auth/passkeys/login-options': () => ({
        status: 200,
        body: { challenge_id: 'c', options: {} },
      }),
      'POST /auth/passkeys/login': () => tokens(),
    });
    const passkey = fakePasskey();
    renderPage(<LoginPage />, api, { passkey });
    expect(screen.getByTestId('simulation-banner')).toBeTruthy();
    fireEvent.click(screen.getByTestId('login'));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/organizations'));
    expect(passkey.get).toHaveBeenCalled();
    expect(api.signedIn).toBe(true);
  });

  it('has no SIMULATION banner in production builds', () => {
    renderPage(<LoginPage />, fakeApi({}).api, { appEnv: 'production' });
    expect(screen.queryByTestId('simulation-banner')).toBeNull();
  });

  it('links this computer with the code from the app, and says when a code is wrong', async () => {
    let first = true;
    const { api, calls } = fakeApi({
      'POST /auth/device-links/redeem': () => {
        if (first) {
          first = false;
          return errorReply('AUTHENTICATION_REQUIRED', 401);
        }
        return { status: 200, body: { link_token: 'aplnk_x', expires_at: '2026-11-29T10:05:00Z' } };
      },
      'POST /auth/passkeys/registration-options': () => ({
        status: 200,
        body: { challenge_id: 'r', options: {} },
      }),
      'POST /auth/passkeys/register': () => ({
        status: 201,
        body: { credential_id: 'k', session: tokens().body },
      }),
    });
    const passkey = fakePasskey();
    renderPage(<LinkPage />, api, { passkey });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'K7M2Q-9XT4H' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connecter cet ordinateur' }));
    expect(await screen.findByText(fr.link.invalid)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Connecter cet ordinateur' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/organizations'));
    expect(passkey.create).toHaveBeenCalled();
    const register = calls.find((c) => c.key === 'POST /auth/passkeys/register')!;
    expect(register.headers['Authorization']).toBe('Bearer aplnk_x');
  });
});

describe('organizations', () => {
  it('shows the empty state, then creates one with an Idempotency-Key and a passkey step-up', async () => {
    let attempts = 0;
    const { api, calls } = fakeApi({
      'POST /auth/passkeys/login': () => tokens(),
      'POST /auth/passkeys/login-options': () => ({
        status: 200,
        body: { challenge_id: 'c', options: {} },
      }),
      'GET /organizations': () => ({ status: 200, body: { organizations: [] } }),
      'POST /organizations': () =>
        ++attempts === 1
          ? errorReply('ADDITIONAL_VERIFICATION_REQUIRED', 403)
          : { status: 201, body: org('OWNER') },
    });
    await signIn(api);
    renderPage(<OrganizationsPage />, api);
    expect(await screen.findByTestId('state-empty')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(fr.orgs.legalName), { target: { value: 'Boutique' } });
    fireEvent.change(screen.getByLabelText(fr.orgs.registrationNumber), {
      target: { value: 'RC/1' },
    });
    fireEvent.change(screen.getByLabelText(fr.orgs.address), { target: { value: 'Akwa, Douala' } });
    fireEvent.click(screen.getByRole('button', { name: fr.orgs.submit }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/organizations/${ORG}`));
    const posts = calls.filter((c) => c.key === 'POST /organizations');
    expect(posts).toHaveLength(2);
    // The retry after the passkey check is the same intent: same key.
    expect(posts[0]!.headers['Idempotency-Key']).toBeTruthy();
    expect(posts[1]!.headers['Idempotency-Key']).toBe(posts[0]!.headers['Idempotency-Key']);
    expect(posts[0]!.body).toMatchObject({ country: 'CM', legal_name: 'Boutique' });
  });

  it.each([
    ['offline', 'state-offline'],
    [errorReply('INTERNAL_ERROR', 500), 'state-error'],
    [errorReply('PERMISSION_DENIED', 403), 'state-denied'],
  ] as const)('shows the %s state', async (reply, testId) => {
    const { api } = fakeApi({
      'POST /auth/passkeys/login': () => tokens(),
      'GET /organizations': () => reply,
    });
    await signIn(api);
    renderPage(<OrganizationsPage />, api);
    expect(await screen.findByTestId(testId)).toBeTruthy();
  });

  it('an owner sees the account, the balance and the team', async () => {
    const { api } = fakeApi(orgRoutes('OWNER'));
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api, { language: 'en' });
    expect(await screen.findByTestId('balance')).toHaveProperty(
      'textContent',
      'Available: 150,000 FCFA',
    );
    expect(screen.getByText('Team')).toBeTruthy();
    expect(await screen.findByText('Test U. (you)')).toBeTruthy();
  });

  it('an owner gets the printable AP code poster: name, code and receive QR, never the balance', async () => {
    const { api } = fakeApi(orgRoutes('OWNER'));
    await signIn(api);
    params.id = ORG;
    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
    renderPage(<OrganizationPage />, api, { language: 'en' });
    const poster = await screen.findByTestId('ap-poster');
    const code = screen.getByTestId('poster-code').textContent;
    expect(code).toMatch(/^AP code: APCM( \d{4}){4}$/);
    const uri = poster.querySelector('[data-testid="qr-uri"]')!.textContent;
    expect(uri).toBe(`aurelius:pay?v=1&acct=${code.replace('AP code: ', '').replace(/ /g, '')}`);
    expect(poster.textContent).not.toMatch(/FCFA|PIN:|Available/);
    fireEvent.click(screen.getByText('Print the poster'));
    expect(print).toHaveBeenCalled();
    print.mockRestore();
  });

  it('a cashier sees its location, never the balance or the team', async () => {
    const { api, calls } = fakeApi(orgRoutes('CASHIER'));
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api, { language: 'en' });
    expect(await screen.findByText('Akwa')).toBeTruthy();
    expect(screen.queryByTestId('balance')).toBeNull();
    expect(screen.queryByText('Team')).toBeNull();
    expect(screen.queryByText('Add a location')).toBeNull();
    // The portal gives cashiers no account; they show the code from the app's AP card.
    expect(screen.queryByTestId('ap-poster')).toBeNull();
    expect(calls.some((c) => c.key.endsWith('/balance') || c.key.endsWith('/memberships'))).toBe(
      false,
    );
  });

  it('another organization is shown as not found', async () => {
    const { api } = fakeApi({ 'POST /auth/passkeys/login': () => tokens() });
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api);
    expect(await screen.findByTestId('state-denied')).toBeTruthy();
  });
});

describe('till', () => {
  it('shows the static QR, what is expected and what was received', async () => {
    const { api } = fakeApi(orgRoutes('CASHIER'));
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api, { language: 'en' });
    const uris = await screen.findAllByTestId('qr-uri');
    expect(uris[0]!.textContent).toBe(`aurelius:pay?v=1&loc=${LOC}`);
    const expected = await screen.findByTestId('expected');
    // A paid request is not expected any more; it shows among the payments received.
    expect(expected.textContent).toContain('S-ABC123');
    expect(expected.textContent).not.toContain('S-PAID01');
    const received = await screen.findByTestId('received');
    expect(received.textContent).toContain('5,000 FCFA');
    expect(received.textContent).toContain('S-PAID01');
    expect(received.textContent).toContain(en.till.confirmation.NOT_REQUIRED);
  });

  it('asks for an exact amount with an Idempotency-Key and shows the signed link', async () => {
    let attempts = 0;
    const routes = {
      ...orgRoutes('CASHIER'),
      'POST /invoices': () =>
        ++attempts === 1
          ? ('offline' as const)
          : {
              status: 201,
              body: {
                ...sale({ amount_minor: '7500', remaining_minor: '7500' }),
                payment_link: {
                  token: LINK,
                  uri: `aurelius:pay?v=1&link=${LINK}`,
                  expires_at: '2026-11-29T10:15:00Z',
                },
              },
            },
    };
    const { api, calls } = fakeApi(routes);
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api);
    await screen.findByTestId('till');
    // The amount is read in the organization's currency, known once its country is loaded.
    await waitFor(() =>
      expect(screen.getByTestId('create-request')).toHaveProperty('disabled', false),
    );
    fireEvent.click(screen.getByTestId('create-request'));
    expect(await screen.findByText(fr.till.invalid)).toBeTruthy();
    expect(calls.some((c) => c.key === 'POST /invoices')).toBe(false);

    fireEvent.change(screen.getByLabelText(fr.till.amount), { target: { value: '7 500' } });
    fireEvent.change(screen.getByLabelText(fr.till.label), { target: { value: 'Table 4' } });
    fireEvent.click(screen.getByTestId('create-request'));
    expect(await screen.findByText(fr.errors.OFFLINE)).toBeTruthy();
    fireEvent.click(screen.getByTestId('create-request'));
    const created = await screen.findByTestId('created-request');
    expect(created.textContent).toContain(`aurelius:pay?v=1&link=${LINK}`);

    const posts = calls.filter((c) => c.key === 'POST /invoices');
    expect(posts).toHaveLength(2);
    // Retrying the same form is the same intent: same key.
    expect(posts[1]!.headers['Idempotency-Key']).toBe(posts[0]!.headers['Idempotency-Key']);
    expect(posts[0]!.body).toEqual({
      organization_id: ORG,
      location_id: LOC,
      amount_minor: '7500',
      currency: 'XAF',
      label: 'Table 4',
      allow_partial: false,
    });
  });

  it.each([
    ['offline', 'state-offline'],
    [errorReply('PERMISSION_DENIED', 403), 'state-denied'],
  ] as const)('shows the %s state for the payments', async (reply, testId) => {
    const { api } = fakeApi({
      ...orgRoutes('CASHIER'),
      [`GET /organizations/${ORG}/collections?location_id=${LOC}`]: () => reply,
    });
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api);
    expect(await screen.findByTestId(testId)).toBeTruthy();
  });

  it('has no till without a location that sells', async () => {
    const { api } = fakeApi({
      ...orgRoutes('MANAGER'),
      [`GET /organizations/${ORG}/locations`]: () => ({
        status: 200,
        body: { locations: [{ ...location, services: ['INVOICES'] }] },
      }),
    });
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api);
    expect(await screen.findByText(fr.till.noSalesLocation)).toBeTruthy();
  });
});

const PAYMENT = '55555555-5555-4555-8555-555555555555';
const REFUND = '66666666-6666-4666-8666-666666666666';
const refundQuote = {
  refund_quote_id: '77777777-7777-4777-8777-777777777777',
  original_order_id: PAYMENT,
  organization_id: ORG,
  currency: 'XAF',
  recipient: { display_name: 'Awa N.', account_number_masked: 'APCM •••• 2314' },
  original: {
    order_id: PAYMENT,
    principal_minor: '5000',
    fee_minor: '50',
    tax_total_minor: '5',
    refunded_minor: '0',
    refundable_minor: '5000',
  },
  principal_minor: '2000',
  fee_minor: '0',
  fee_rule_version: 'FICTIONAL_REFUND_FEE@1',
  taxes: [],
  tax_total_minor: '0',
  total_debit_minor: '2000',
  recipient_credit_minor: '2000',
  not_refunded: { fee_minor: '50', tax_total_minor: '5' },
  requires_second_approver: false,
  reason: 'Article retourné',
  quote_hash: 'a'.repeat(64),
  expires_at: '2026-11-29T10:15:00Z',
  simulation: true,
};
const refundOrder = (patch: Record<string, unknown> = {}) => ({
  ...refundQuote,
  refund_order_id: REFUND,
  status: 'AWAITING_AUTHORIZATION',
  status_reason: null,
  notice_key: 'refund.principal_only',
  prepared_by_me: true,
  approved_by_me: false,
  can_approve: true,
  created_at: '2026-11-29T10:00:00Z',
  completed_at: null,
  ...patch,
});
const proof = {
  status: 201,
  body: {
    refund_order_id: REFUND,
    quote_hash: 'a'.repeat(64),
    challenge_id: '88888888-8888-4888-8888-888888888888',
    pin_verification_token: 'apvt_x',
    expires_at: '2026-11-29T10:02:00Z',
    options: { challenge: 'c' },
  },
};

describe('refunds', () => {
  it('an owner refunds part of a payment: amount, reason, what is not refunded, PIN and passkey', async () => {
    const { api, calls } = fakeApi({
      ...orgRoutes('OWNER'),
      [`POST /payment-orders/${PAYMENT}/refund-quotes`]: () => ({ status: 201, body: refundQuote }),
      'POST /refund-orders': () => ({ status: 201, body: refundOrder() }),
      [`POST /refund-orders/${REFUND}/pin-verifications`]: () => proof,
      [`POST /refund-orders/${REFUND}/authorizations`]: () => ({
        status: 201,
        body: refundOrder({ status: 'COMPLETED', approved_by_me: true, can_approve: false }),
      }),
    });
    const passkey = fakePasskey();
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api, { passkey });
    fireEvent.click(await screen.findByTestId(`refund-${PAYMENT}`));
    fireEvent.change(screen.getByLabelText(fr.refunds.amountField), { target: { value: '2000' } });
    fireEvent.change(screen.getByLabelText(fr.refunds.reason), {
      target: { value: 'Article retourné' },
    });
    fireEvent.click(screen.getByTestId('refund-prepare'));
    const summary = await screen.findByTestId('refund-summary');
    expect(summary.textContent).toContain('Awa N.');
    expect(summary.textContent).toContain('50 FCFA');
    fireEvent.click(screen.getByTestId('refund-confirm'));
    fireEvent.change(await screen.findByLabelText(fr.refunds.pin), { target: { value: '483920' } });
    fireEvent.click(screen.getByTestId(`approve-${REFUND}`));
    expect(await screen.findByText(fr.refunds.done)).toBeTruthy();
    expect(passkey.get).toHaveBeenCalledWith({ challenge: 'c' });

    const quoteCall = calls.find((c) => c.key.endsWith('/refund-quotes'))!;
    expect(quoteCall.body).toEqual({ amount_minor: '2000', reason: 'Article retourné' });
    expect(quoteCall.headers['Idempotency-Key']).toBeTruthy();
    // The PIN goes to its own check only, never with the authorization.
    const auth = calls.find((c) => c.key.endsWith('/authorizations'))!;
    expect(auth.headers['Idempotency-Key']).toBeTruthy();
    expect(JSON.stringify(auth.body)).not.toContain('483920');
    expect(auth.body).toMatchObject({ challenge_id: proof.body.challenge_id });
  });

  it('a cashier prepares a refund that waits for an owner or a manager', async () => {
    const { api, calls } = fakeApi({
      ...orgRoutes('CASHIER'),
      [`POST /payment-orders/${PAYMENT}/refund-quotes`]: () => ({ status: 201, body: refundQuote }),
      'POST /refund-orders': () => ({ status: 201, body: refundOrder({ can_approve: false }) }),
    });
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api);
    fireEvent.click(await screen.findByTestId(`refund-${PAYMENT}`));
    fireEvent.change(screen.getByLabelText(fr.refunds.reason), { target: { value: 'Erreur' } });
    fireEvent.click(screen.getByTestId('refund-prepare'));
    fireEvent.click(await screen.findByTestId('refund-confirm'));
    expect(await screen.findByText(fr.refunds.waiting)).toBeTruthy();
    expect(calls.some((c) => c.key.includes('pin-verifications'))).toBe(false);
    // The whole remaining amount is proposed by default.
    expect(calls.find((c) => c.key.endsWith('/refund-quotes'))!.body).toMatchObject({
      amount_minor: '5000',
    });
  });

  it('says why an approval is refused: second person required, beyond what is refundable', async () => {
    let attempt = 0;
    const { api } = fakeApi({
      ...orgRoutes('MANAGER'),
      [`GET /organizations/${ORG}/refund-orders`]: () => ({
        status: 200,
        body: { refunds: [refundOrder({ prepared_by_me: false })] },
      }),
      [`POST /refund-orders/${REFUND}/pin-verifications`]: () =>
        ++attempt === 1
          ? {
              status: 403,
              body: {
                error: {
                  code: 'PERMISSION_DENIED',
                  message: 'x',
                  correlation_id: 't',
                  details: { reason: 'SECOND_APPROVER_REQUIRED' },
                },
              },
            }
          : proof,
      [`POST /refund-orders/${REFUND}/authorizations`]: () => ({
        status: 400,
        body: {
          error: {
            code: 'VALIDATION_FAILED',
            message: 'x',
            correlation_id: 't',
            details: { fields: ['amount_minor'], refundable_minor: '1000' },
          },
        },
      }),
    });
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api, { language: 'en' });
    const list = await screen.findByTestId('refunds');
    expect(list.textContent).toContain(en.refunds.status.AWAITING_AUTHORIZATION);
    fireEvent.change(screen.getByLabelText(en.refunds.pin), { target: { value: '483920' } });
    fireEvent.click(screen.getByTestId(`approve-${REFUND}`));
    expect(await screen.findByText(en.refunds.secondApprover)).toBeTruthy();
    // The PIN field is cleared after every attempt.
    expect(screen.getByLabelText<HTMLInputElement>(en.refunds.pin).value).toBe('');
    fireEvent.change(screen.getByLabelText(en.refunds.pin), { target: { value: '483920' } });
    fireEvent.click(screen.getByTestId(`approve-${REFUND}`));
    expect(
      await screen.findByText('This amount is more than what remains refundable (1,000 FCFA).'),
    ).toBeTruthy();
  });
});

describe('session', () => {
  it('refreshes once on an expired access token, then signs out if refresh fails', async () => {
    let refreshOk = true;
    const { api, calls } = fakeApi({
      'POST /auth/passkeys/login': () => tokens(1),
      'POST /auth/refresh': () =>
        refreshOk ? tokens(2) : errorReply('AUTHENTICATION_REQUIRED', 401),
      'GET /organizations': () => errorReply('AUTHENTICATION_REQUIRED', 401),
    });
    await signIn(api);
    await expect(api.organizations()).rejects.toMatchObject({ code: 'AUTHENTICATION_REQUIRED' });
    expect(calls.filter((c) => c.key === 'GET /organizations')).toHaveLength(2);
    expect(calls.filter((c) => c.key === 'GET /organizations')[1]!.headers['Authorization']).toBe(
      'Bearer access-2',
    );
    refreshOk = false;
    await expect(api.organizations()).rejects.toMatchObject({ code: 'AUTHENTICATION_REQUIRED' });
    expect(api.signedIn).toBe(false);
  });
});

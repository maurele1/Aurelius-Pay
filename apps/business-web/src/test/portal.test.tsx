import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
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
};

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

  it('a cashier sees its location, never the balance or the team', async () => {
    const { api, calls } = fakeApi(orgRoutes('CASHIER'));
    await signIn(api);
    params.id = ORG;
    renderPage(<OrganizationPage />, api, { language: 'en' });
    expect(await screen.findByText('Akwa')).toBeTruthy();
    expect(screen.queryByTestId('balance')).toBeNull();
    expect(screen.queryByText('Team')).toBeNull();
    expect(screen.queryByText('Add a location')).toBeNull();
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

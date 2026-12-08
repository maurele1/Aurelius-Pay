import { fireEvent, screen } from 'expo-router/testing-library';
import { ACCOUNT_ID, FakeBackend, incoming } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const REG = '77777777-7777-4777-8777-777777777777';

function signupBackend() {
  const backend = new FakeBackend();
  const status = (next: string) => ({
    status: 200,
    body: {
      registration_id: REG,
      account_id: 'a',
      account_status: 'DRAFT',
      kyc_status: 'VERIFIED',
      account_number: null,
      steps: {},
      next_step: next,
      simulation: true,
    },
  });
  backend
    .on('POST /registrations', () => ({
      status: 201,
      body: { registration_id: REG, registration_token: 'reg-token' },
    }))
    .on('POST /auth/passkeys/registration-options', () => ({
      status: 200,
      body: {
        challenge_id: 'c',
        options: {
          challenge: 'x',
          rp: { id: 'localhost', name: 'A' },
          user: { id: 'u', name: 'u', displayName: 'u' },
        },
      },
    }))
    .on('POST /auth/passkeys/register', () => ({
      status: 201,
      body: { credential_id: 'k', session: { access_token: 'access', refresh_token: 'refresh' } },
    }))
    .on(`POST /registrations/${REG}/identity`, () => status('CREATE_PIN'))
    .on('POST /security/pin', () => ({ status: 201, body: { pin_set: true } }));
  return backend;
}

async function pressPin(pin: string) {
  for (const d of pin) await fireEvent.press(screen.getByTestId(`pin-key-${d}`));
}

describe('signup', () => {
  it('language, consent, passkey, identity, PIN twice, backup codes, then the account number', async () => {
    const backend = signupBackend();
    await setup(allRoutes, '/welcome', { backend, signedIn: false });

    // Nothing starts before the terms are accepted.
    expect(screen.getByTestId('create').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(screen.getByText('English'));
    expect(await screen.findByText('Welcome to AURELIUS PAY')).toBeTruthy();
    await fireEvent.press(screen.getByText('Français'));
    await fireEvent(screen.getByTestId('terms'), 'valueChange', true);
    await fireEvent.press(screen.getByTestId('create'));

    expect(await screen.findByText('Ton identité')).toBeTruthy();
    expect(backend.calls.find((c) => c.path === '/registrations')!.body).toEqual({
      language: 'fr',
      country: 'CM',
      terms_version: 'test-terms',
    });
    expect(
      backend.calls.find((c) => c.path === '/auth/passkeys/register')!.headers.Authorization,
    ).toBe('Bearer reg-token');

    await fireEvent.changeText(screen.getByLabelText('Prénom'), 'Awa');
    await fireEvent.changeText(screen.getByLabelText('Nom'), 'Ngono');
    await fireEvent.changeText(
      screen.getByLabelText('Date de naissance (AAAA-MM-JJ)'),
      '1990-05-17',
    );
    await fireEvent.changeText(screen.getByLabelText('Numéro de la pièce'), 'CM-001');
    await fireEvent.press(screen.getByTestId('submit-identity'));

    // PIN: nothing prefilled; a different confirmation starts again.
    expect(await screen.findByText('Crée ton code PIN de paiement')).toBeTruthy();
    await pressPin('246813');
    expect(await screen.findByText('Confirme ton code PIN')).toBeTruthy();
    await pressPin('246814');
    expect(await screen.findByText(/pas identiques/)).toBeTruthy();
    expect(backend.calls.some((c) => c.path === '/security/pin')).toBe(false);
    await pressPin('246813');
    await pressPin('246813');

    expect(await screen.findByText('ABCD-EFGH-IJKL-MNOP')).toBeTruthy();
    expect(backend.calls.find((c) => c.path === '/security/pin')!.body).toEqual({
      pin: '246813',
      pin_confirmation: '246813',
    });
    expect(JSON.stringify(screen.toJSON())).not.toContain('246813');
    await fireEvent.press(screen.getByText('Je les ai notés'));

    expect(await screen.findByText('APCM 1111 2222 3333 4444')).toBeTruthy();
    expect(screen.getByText('500 000 FCFA')).toBeTruthy();
  });
});

describe('login', () => {
  it('opens a session with the passkey and goes home', async () => {
    const backend = new FakeBackend();
    const ctx = await setup(allRoutes, '/login', { backend, signedIn: false });
    await fireEvent.press(screen.getByTestId('login'));
    expect(await screen.findByText('Solde disponible')).toBeTruthy();
    expect(ctx.passkey.gets).toBe(1);
    expect(ctx.services.api.session.accessToken).toBe('access');
  });

  it('an expired access token is refreshed once, transparently', async () => {
    const backend = new FakeBackend();
    let expired = true;
    const normal = backend.routes['GET /accounts']!;
    backend.on('GET /accounts', (c) => {
      if (expired && c.headers.Authorization === 'Bearer access') {
        expired = false;
        return backend.error('AUTHENTICATION_REQUIRED', 401);
      }
      return normal(c);
    });
    await setup(allRoutes, '/home', { backend });
    expect(await screen.findByText('Solde disponible')).toBeTruthy();
    expect(backend.calls.filter((c) => c.path === '/auth/refresh')).toHaveLength(1);
  });
});

describe('home', () => {
  it('shows available and held amounts, hides the balance on request, opens the five actions', async () => {
    await setup(allRoutes, '/home');
    expect(await screen.findByText('95 000 FCFA')).toBeTruthy();
    expect(screen.getByText('Réservé : 5 000 FCFA')).toBeTruthy();
    for (const a of ['send', 'pay', 'receive', 'deposit', 'withdraw'])
      expect(screen.getByTestId(`action-${a}`)).toBeTruthy();
    expect(screen.getByText('Maman')).toBeTruthy();
    expect(screen.getByText('De Paul B.')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('toggle-balance'));
    expect(screen.queryByText('95 000 FCFA')).toBeNull();
    expect(screen.getByText('••••••')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('action-deposit'));
    expect(await screen.findByText('Déposer des espèces')).toBeTruthy();
  });

  it('receive shows the number and the receive QR payload', async () => {
    await setup(allRoutes, '/receive');
    expect(await screen.findByTestId('qr-payload')).toBeTruthy();
    expect(screen.getByText('aurelius:pay?v=1&acct=APCM1111222233334444')).toBeTruthy();
  });

  it('history filters by direction', async () => {
    const backend = new FakeBackend();
    await setup(allRoutes, '/history', { backend });
    expect(await screen.findByText('De Paul B.')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('filter-OUT'));
    await screen.findByText('De Paul B.');
    expect(backend.calls.some((c) => c.path.endsWith('/activity'))).toBe(true);
  });

  it('shows a refund received and says the original fee and taxes are not refunded', async () => {
    const backend = new FakeBackend().on(`GET /accounts/${ACCOUNT_ID}/activity`, () => ({
      status: 200,
      body: {
        items: [
          {
            ...incoming,
            activity_id: 'in:99999999-9999-4999-8999-999999999999',
            kind: 'REFUND',
            amount_minor: '4000',
            principal_minor: '4000',
            counterparty: {
              display_name: 'Boutique Akwa',
              account_number_masked: 'APCM •••• 1234',
            },
          },
        ],
        next_cursor: null,
      },
    }));
    await setup(allRoutes, '/history', { backend });
    expect(await screen.findByText('Remboursement de Boutique Akwa')).toBeTruthy();
    expect(screen.getByText(/frais et taxes du paiement d’origine ne le sont pas/)).toBeTruthy();
  });

  it('shows a salary with the employer and the period', async () => {
    const backend = new FakeBackend().on(`GET /accounts/${ACCOUNT_ID}/activity`, () => ({
      status: 200,
      body: {
        items: [
          {
            ...incoming,
            activity_id: 'in:77777777-7777-4777-8777-777777777777',
            kind: 'SALARY',
            amount_minor: '150000',
            principal_minor: '150000',
            salary_period: '2026-11',
            counterparty: {
              display_name: 'Employeur Test SARL',
              account_number_masked: 'APCM •••• 9012',
            },
          },
        ],
        next_cursor: null,
      },
    }));
    await setup(allRoutes, '/history', { backend });
    expect(await screen.findByText('Salaire de Employeur Test SARL · 2026-11')).toBeTruthy();
  });

  it('shows a cash deposit with the agent and its point', async () => {
    const backend = new FakeBackend().on(`GET /accounts/${ACCOUNT_ID}/activity`, () => ({
      status: 200,
      body: {
        items: [
          {
            ...incoming,
            activity_id: 'in:88888888-8888-4888-8888-888888888888',
            kind: 'CASH_DEPOSIT',
            amount_minor: '20000',
            principal_minor: '20000',
            cash_operation_id: '88888888-8888-4888-8888-888888888888',
            counterparty: {
              display_name: 'Agent Akwa — Point Akwa',
              account_number_masked: 'APCM •••• 5678',
            },
          },
        ],
        next_cursor: null,
      },
    }));
    await setup(allRoutes, '/history', { backend });
    expect(await screen.findByText('Dépôt d’espèces chez Agent Akwa — Point Akwa')).toBeTruthy();
  });

  it('shows a cash withdrawal with its fee and taxes', async () => {
    const backend = new FakeBackend().on(`GET /accounts/${ACCOUNT_ID}/activity`, () => ({
      status: 200,
      body: {
        items: [
          {
            ...incoming,
            activity_id: 'out:77777777-7777-4777-8777-777777777777',
            direction: 'OUT',
            kind: 'CASH_WITHDRAWAL',
            amount_minor: '20220',
            principal_minor: '20000',
            fee_minor: '200',
            tax_total_minor: '20',
            cash_operation_id: '77777777-7777-4777-8777-777777777777',
            counterparty: {
              display_name: 'Agent Akwa — Point Akwa',
              account_number_masked: 'APCM •••• 5678',
            },
          },
        ],
        next_cursor: null,
      },
    }));
    await setup(allRoutes, '/history', { backend });
    expect(await screen.findByText('Retrait d’espèces chez Agent Akwa — Point Akwa')).toBeTruthy();
    expect(screen.getByText(/200/)).toBeTruthy();
  });

  it('asks the country when several are open, and sends the one chosen (ADR-0026)', async () => {
    const backend = signupBackend().on('GET /countries', () => ({
      status: 200,
      body: {
        countries: [
          { code: 'CM', currency: 'XAF', currency_decimals: 0, time_zone: 'Africa/Douala' },
          { code: 'GA', currency: 'XAF', currency_decimals: 0, time_zone: 'Africa/Libreville' },
        ],
      },
    }));
    await setup(allRoutes, '/welcome', { backend, signedIn: false });
    await fireEvent(screen.getByTestId('terms'), 'valueChange', true);
    // No country is chosen for the person when there is a choice.
    expect((await screen.findByTestId('country-GA')).props.accessibilityState).toBeTruthy();
    expect(screen.getByTestId('create').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(screen.getByTestId('country-GA'));
    await fireEvent.press(screen.getByTestId('create'));
    expect(await screen.findByText('Ton identité')).toBeTruthy();
    expect(backend.calls.find((c) => c.path === '/registrations')!.body).toMatchObject({
      country: 'GA',
    });
  });

  it('logout clears the session', async () => {
    const ctx = await setup(allRoutes, '/account');
    await fireEvent.press(await screen.findByTestId('logout'));
    expect(await screen.findByText('Bienvenue sur AURELIUS PAY')).toBeTruthy();
    expect(ctx.services.api.session.accessToken).toBeNull();
  });
});

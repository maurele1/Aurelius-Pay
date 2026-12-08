import { fireEvent, screen } from 'expo-router/testing-library';
import { Linking } from 'react-native';
import type { WalletTopup } from '../api/client';
import { ACCOUNT_ID, FakeBackend } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const TOPUP_ID = '99999999-9999-4999-8999-999999999999';

function topup(status: WalletTopup['status'], patch: Partial<WalletTopup> = {}): WalletTopup {
  return {
    wallet_topup_id: TOPUP_ID,
    reference: 'TU-ABCDEF123456',
    payment_account_id: ACCOUNT_ID,
    method: 'ORANGE_MONEY',
    status,
    currency: 'XAF',
    principal_minor: '15000',
    fee_minor: '0',
    taxes: [],
    tax_total_minor: '0',
    total_minor: '15000',
    payer_phone: '+237•••••12',
    provider_reference: status === 'QUOTED' ? null : 'SIM-123',
    hosted_page_url: null,
    credited: status === 'SUCCEEDED',
    charged_back: false,
    quote_expires_at: new Date(Date.now() + 300_000).toISOString(),
    started_at: status === 'QUOTED' ? null : new Date().toISOString(),
    completed_at: null,
    created_at: new Date().toISOString(),
    simulation: true,
    ...patch,
  };
}

function topupBackend(open = ['MTN_MOMO', 'ORANGE_MONEY', 'CARD', 'CORRIDOR_PARTNER']) {
  let state = topup('QUOTED');
  const backend = new FakeBackend()
    .on('GET /funding-methods', () => ({
      status: 200,
      body: {
        country: 'CM',
        funding_methods: open.map((method) => ({ method, provider_name: null, simulation: true })),
      },
    }))
    .on('POST /wallet-topups', () => ({ status: 201, body: state }))
    .on(`POST /wallet-topups/${TOPUP_ID}/start`, () => {
      state = topup('PENDING');
      return { status: 200, body: { ...state, next: 'APPROVE_ON_PHONE' } };
    })
    .on(`GET /wallet-topups/${TOPUP_ID}`, () => ({ status: 200, body: state }));
  return {
    backend,
    set: (s: WalletTopup) => {
      state = s;
    },
  };
}

describe('top-up by mobile money (customer app)', () => {
  it('quotes, sends the request to the phone, then shows the credit once confirmed', async () => {
    const { backend, set } = topupBackend();
    await setup(allRoutes, '/home', { backend });
    await fireEvent.press(await screen.findByTestId('action-topup'));
    // Only the open methods are offered; the partner's transfer is not a top-up of one's own.
    expect(await screen.findByTestId('topup-method-MTN_MOMO')).toBeTruthy();
    expect(screen.getByTestId('topup-method-CARD')).toBeTruthy();
    expect(screen.queryByTestId('topup-method-CORRIDOR_PARTNER')).toBeNull();
    await fireEvent.press(screen.getByTestId('topup-method-ORANGE_MONEY'));
    await fireEvent.changeText(screen.getByTestId('topup-amount'), '15 000');
    await fireEvent.changeText(screen.getByTestId('topup-phone'), '+237 670 00 00 12');
    await fireEvent.press(screen.getByTestId('topup-quote'));
    expect(
      await screen.findByText('Simulation : aucun opérateur réel, frais et taxes fictifs.'),
    ).toBeTruthy();

    const post = backend.calls.find((c) => c.method === 'POST' && c.path === '/wallet-topups')!;
    expect(post.body).toEqual({
      payment_account_id: ACCOUNT_ID,
      method: 'ORANGE_MONEY',
      amount_minor: '15000',
      payer_phone: '+237670000012',
    });
    expect(post.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);

    await fireEvent.press(screen.getByTestId('topup-start'));
    expect(await screen.findByText('En attente de ton approbation')).toBeTruthy();
    expect(screen.getByText('Approuve la demande sur le téléphone +237•••••12.')).toBeTruthy();
    const start = backend.calls.find((c) => c.path === `/wallet-topups/${TOPUP_ID}/start`)!;
    expect(start.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);

    set(topup('SUCCEEDED', { completed_at: new Date().toISOString() }));
    await fireEvent.press(screen.getByTestId('topup-refresh'));
    expect(await screen.findByText('Compte rechargé')).toBeTruthy();
    expect(screen.queryByTestId('topup-refresh')).toBeNull();
  });

  it('a lost answer resends the same request with the same key', async () => {
    const { backend } = topupBackend();
    let lost = true;
    backend.on('POST /wallet-topups', () =>
      lost ? 'offline' : { status: 201, body: topup('QUOTED') },
    );
    await setup(allRoutes, '/topup', { backend });
    await fireEvent.changeText(await screen.findByTestId('topup-amount'), '15000');
    await fireEvent.changeText(screen.getByTestId('topup-phone'), '+237670000012');
    await fireEvent.press(screen.getByTestId('topup-quote'));
    lost = false;
    await fireEvent.press(await screen.findByTestId('topup-quote'));
    expect(await screen.findByTestId('topup-start')).toBeTruthy();
    const keys = backend.calls
      .filter((c) => c.method === 'POST' && c.path === '/wallet-topups')
      .map((c) => c.headers['Idempotency-Key']);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('a card top-up asks for no number, opens the acquirer page and waits for its confirmation', async () => {
    const PAGE = 'https://simulation.invalid/card/SIM-CARD-1';
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const { backend } = topupBackend();
    let state = topup('QUOTED', { method: 'CARD', payer_phone: null });
    backend
      .on('POST /wallet-topups', () => ({ status: 201, body: state }))
      .on(`POST /wallet-topups/${TOPUP_ID}/start`, () => {
        state = topup('PENDING', { method: 'CARD', payer_phone: null, hosted_page_url: PAGE });
        return { status: 200, body: { ...state, next: { kind: 'HOSTED_PAGE', url: PAGE } } };
      })
      .on(`GET /wallet-topups/${TOPUP_ID}`, () => ({ status: 200, body: state }));
    await setup(allRoutes, '/topup', { backend });
    await fireEvent.press(await screen.findByTestId('topup-method-CARD'));
    expect(screen.queryByTestId('topup-phone')).toBeNull();
    await fireEvent.changeText(screen.getByTestId('topup-amount'), '15000');
    await fireEvent.press(screen.getByTestId('topup-quote'));
    await fireEvent.press(await screen.findByTestId('topup-start'));
    expect(
      await screen.findByText('Termine le paiement sur la page sécurisée de la carte.'),
    ).toBeTruthy();
    expect(open).toHaveBeenCalledWith(PAGE);
    const post = backend.calls.find((c) => c.method === 'POST' && c.path === '/wallet-topups')!;
    expect(post.body).toEqual({
      payment_account_id: ACCOUNT_ID,
      method: 'CARD',
      amount_minor: '15000',
    });
    await fireEvent.press(screen.getByTestId('topup-open-card-page'));
    expect(open).toHaveBeenCalledTimes(2);

    state = topup('SUCCEEDED', { method: 'CARD', payer_phone: null, charged_back: true });
    await fireEvent.press(screen.getByTestId('topup-refresh'));
    expect(await screen.findByText('Compte rechargé')).toBeTruthy();
    expect(screen.getByText(/contesté auprès de la banque/)).toBeTruthy();
    open.mockRestore();
  });

  it('says so when no method is open', async () => {
    const { backend } = topupBackend([]);
    await setup(allRoutes, '/topup', { backend });
    expect(
      await screen.findByText('Aucun moyen de recharge n’est ouvert pour l’instant.'),
    ).toBeTruthy();
    expect(screen.queryByTestId('topup-amount')).toBeNull();
  });

  it('shows a failed top-up as not credited', async () => {
    const { backend } = topupBackend();
    backend.on(`GET /wallet-topups/${TOPUP_ID}`, () => ({ status: 200, body: topup('FAILED') }));
    await setup(allRoutes, `/topup/${TOPUP_ID}`, { backend });
    expect(await screen.findByText('Recharge échouée')).toBeTruthy();
    expect(screen.getByText('La recharge n’a pas abouti. Rien n’a été crédité.')).toBeTruthy();
  });
});

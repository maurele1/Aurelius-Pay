import { fireEvent, screen } from 'expo-router/testing-library';
import { ACCOUNT_ID, FakeBackend } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const SESSION = '77777777-7777-4777-8777-777777777777';
const REF = 'PX0123456789ABCDEFGHJK';

const card = {
  channels: {
    quick_pay: true,
    payment_requests: false,
    qr_receive: true,
    proximity: true,
    proximity_ble: false,
    nfc: false,
  },
  receive_accounts: [
    {
      kind: 'PERSONAL',
      account_id: ACCOUNT_ID,
      ap_code: 'APCM1111222233334444',
      ap_code_display: 'APCM 1111 2222 3333 4444',
      display_name: 'Marc Y.',
      currency: 'XAF',
      status: 'ACTIVE',
      can_receive: true,
    },
  ],
};

function session(over: Record<string, unknown> = {}) {
  return {
    session_id: SESSION,
    channel: 'QR',
    status: 'WAITING',
    side: 'INITIATOR',
    me: { role: null, account_kind: 'PERSONAL' },
    partner: null,
    direction: null,
    amount_minor: null,
    currency: 'XAF',
    order: null,
    expires_at: new Date(Date.now() + 120_000).toISOString(),
    created_at: new Date().toISOString(),
    ...over,
  };
}

const paired = {
  status: 'PAIRED',
  partner: { display_name: 'Awa N.', account_kind: 'PERSONAL', role: null },
};

function moneyCalls(backend: FakeBackend) {
  return backend.calls.filter((c) => /^\/payment-(quotes|orders)/.test(c.path));
}

describe('nearby (proximity sessions)', () => {
  it('opens from the card, shows the rendezvous QR, then the verified partner and the roles', async () => {
    let current = session();
    const backend = new FakeBackend()
      .on('GET /ap-card', () => ({ status: 200, body: card }))
      .on('POST /proximity-sessions', () => ({
        status: 201,
        body: { ...session(), reference: REF, qr_payload: `aurelius:meet?v=1&ref=${REF}` },
      }))
      .on(`GET /proximity-sessions/${SESSION}`, () => ({ status: 200, body: current }))
      .on(`POST /proximity-sessions/${SESSION}/role`, () => ({
        status: 200,
        body: session({ ...paired, me: { role: 'RECEIVE', account_kind: 'PERSONAL' } }),
      }));
    await setup(allRoutes, '/card', { backend });
    await fireEvent.press(await screen.findByTestId('card-nearby'));
    await fireEvent.press(await screen.findByTestId('nearby-show'));
    expect(await screen.findByTestId('nearby-qr')).toBeTruthy();
    expect(screen.getByText(REF)).toBeTruthy();
    const open = backend.calls.find(
      (c) => c.method === 'POST' && c.path === '/proximity-sessions',
    )!;
    expect(open.body).toEqual({ channel: 'QR', account_id: ACCOUNT_ID });

    // The partner joins: the server now shows them.
    current = session(paired);
    await fireEvent.press(screen.getByTestId('nearby-refresh'));
    expect(await screen.findByText('Awa N.')).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('nearby-amount'), '1 500');
    await fireEvent.press(screen.getByTestId('nearby-receive-role'));
    expect(await screen.findByText(/Tu as choisi de recevoir/)).toBeTruthy();
    const role = backend.calls.find((c) => c.path.endsWith('/role'))!;
    expect(role.body).toEqual({ role: 'RECEIVE', amount_minor: '1500' });
    // Receiving never asks for a quote, an order or a PIN.
    expect(moneyCalls(backend)).toEqual([]);
  });

  it('joins by typed reference; once the direction is set the payer goes to the fixed amount', async () => {
    const ready = session({
      ...paired,
      side: 'JOINER',
      status: 'READY',
      me: { role: 'PAY', account_kind: 'PERSONAL' },
      partner: { display_name: 'Awa N.', account_kind: 'PERSONAL', role: 'RECEIVE' },
      direction: 'PAY',
      amount_minor: '1500',
    });
    const backend = new FakeBackend()
      .on('GET /ap-card', () => ({ status: 200, body: card }))
      .on('POST /proximity-sessions/join', () => ({ status: 200, body: ready }))
      .on(`GET /proximity-sessions/${SESSION}`, () => ({ status: 200, body: ready }))
      .on('POST /beneficiary-lookups', () => ({
        status: 201,
        body: {
          beneficiary_lookup_id: '55555555-5555-4555-8555-555555555555',
          display_name: 'Awa N.',
          account_number_masked: 'APCM •••• 2314',
          currency: 'XAF',
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          merchant: false,
          account_kind: 'PERSONAL',
          proximity: { session_id: SESSION, amount_minor: '1500' },
        },
      }));
    await setup(allRoutes, '/nearby', { backend });
    await fireEvent.changeText(await screen.findByTestId('nearby-reference'), REF.toLowerCase());
    await fireEvent.press(screen.getByTestId('nearby-join'));
    const join = backend.calls.find((c) => c.path === '/proximity-sessions/join')!;
    expect(join.body).toEqual({ reference: REF, account_id: ACCOUNT_ID });
    await fireEvent.press(await screen.findByTestId('nearby-pay'));
    const amount = await screen.findByTestId('amount');
    expect(amount.props.value).toBe('1500');
    expect(amount.props.editable).toBe(false);
    const lookup = backend.calls.find((c) => c.path === '/beneficiary-lookups')!;
    expect(lookup.body).toEqual({ proximity_session_id: SESSION });
    // Opening the session asked for no quote and no order: the PIN comes after the review.
    expect(moneyCalls(backend)).toEqual([]);
  });

  it('refuses a malformed reference before calling the server', async () => {
    const backend = new FakeBackend().on('GET /ap-card', () => ({ status: 200, body: card }));
    await setup(allRoutes, '/nearby', { backend });
    await fireEvent.changeText(await screen.findByTestId('nearby-reference'), 'PX123');
    await fireEvent.press(screen.getByTestId('nearby-join'));
    expect(await screen.findByText(/pas un QR de rendez-vous/)).toBeTruthy();
    expect(backend.calls.some((c) => c.path.startsWith('/proximity-sessions'))).toBe(false);
  });

  it('explains when both chose the same role (T10)', async () => {
    const backend = new FakeBackend()
      .on(`GET /proximity-sessions/${SESSION}`, () => ({
        status: 200,
        body: session({
          ...paired,
          partner: { display_name: 'Awa N.', account_kind: 'PERSONAL', role: 'RECEIVE' },
        }),
      }))
      .on(`POST /proximity-sessions/${SESSION}/role`, () => ({
        status: 409,
        body: {
          error: {
            code: 'CONFLICT',
            message: 'x',
            details: { reason: 'SAME_ROLE', partner_role: 'RECEIVE' },
          },
        },
      }));
    await setup(allRoutes, `/nearby/${SESSION}`, { backend });
    expect(await screen.findByText(/a choisi de recevoir/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('nearby-receive-role'));
    expect(await screen.findByText(/le même rôle/)).toBeTruthy();
    expect(moneyCalls(backend)).toEqual([]);
  });

  it('shows the same payment reference once paid, and hides the entry while closed', async () => {
    const backend = new FakeBackend().on(`GET /proximity-sessions/${SESSION}`, () => ({
      status: 200,
      body: session({
        ...paired,
        status: 'COMPLETED',
        direction: 'RECEIVE',
        order: { order_id: '22222222-2222-4222-8222-222222222222', status: 'COMPLETED' },
      }),
    }));
    await setup(allRoutes, `/nearby/${SESSION}`, { backend });
    expect(await screen.findByText('Paiement reçu.')).toBeTruthy();
    expect(screen.getByText(/22222222-2222-4222-8222-222222222222/)).toBeTruthy();
    expect(screen.queryByTestId('nearby-cancel')).toBeNull();
  });
});

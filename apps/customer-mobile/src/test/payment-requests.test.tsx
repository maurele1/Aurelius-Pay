import { fireEvent, screen } from 'expo-router/testing-library';
import { FakeBackend } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const REQ = '99999999-9999-4999-8999-999999999999';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';

function request(direction: 'INCOMING' | 'OUTGOING', status = 'OPEN') {
  return {
    request_id: REQ,
    direction,
    status,
    payment_in_progress: false,
    amount_minor: '2500',
    currency: 'XAF',
    reason: 'Part du taxi',
    payee: {
      display_name: 'Awa N.',
      account_kind: 'PERSONAL',
      account_number_masked: 'APCM •••• 2314',
    },
    payer: {
      display_name: 'Marc Y.',
      account_number_masked: 'APCM •••• 4444',
      ...(direction === 'OUTGOING' ? { ap_code_display: 'APCM 1111 2222 3333 4444' } : {}),
    },
    paid_order_id: null,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    created_at: new Date().toISOString(),
    closed_at: null,
  };
}

const card = {
  channels: {
    quick_pay: true,
    payment_requests: true,
    qr_receive: true,
    proximity: false,
    proximity_ble: false,
    nfc: false,
  },
  receive_accounts: [
    {
      kind: 'PERSONAL',
      account_id: ACCOUNT,
      ap_code: 'APCM1111222233334444',
      ap_code_display: 'APCM 1111 2222 3333 4444',
      display_name: 'Marc Y.',
      currency: 'XAF',
      status: 'ACTIVE',
      can_receive: true,
    },
  ],
};

describe('payment requests', () => {
  it('pays an incoming request at the requested amount, through the usual review', async () => {
    const backend = new FakeBackend()
      .on('GET /payment-requests', () => ({
        status: 200,
        body: { requests: [request('INCOMING')] },
      }))
      .on(`GET /payment-requests/${REQ}`, () => ({ status: 200, body: request('INCOMING') }));
    await setup(allRoutes, '/requests', { backend });
    await fireEvent.press(await screen.findByTestId(`request-${REQ}`));
    expect(await screen.findByText('Part du taxi')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('request-pay'));
    const amount = await screen.findByTestId('amount');
    expect(amount.props.value).toBe('2500');
    expect(amount.props.editable).toBe(false);
    const lookup = backend.calls.find((c) => c.path === '/beneficiary-lookups')!;
    expect(lookup.body).toEqual({ payment_request_id: REQ });
    // Opening the request asked for no quote and no order.
    expect(backend.calls.some((c) => c.path === '/payment-quotes')).toBe(false);
    await fireEvent.press(screen.getByTestId('get-quote'));
    expect(await screen.findByText(/Vérifie le paiement/)).toBeTruthy();
  });

  it('declines, or blocks and reports, without any payment call', async () => {
    const backend = new FakeBackend()
      .on(`GET /payment-requests/${REQ}`, () => ({ status: 200, body: request('INCOMING') }))
      .on(`POST /payment-requests/${REQ}/decline`, () => ({
        status: 200,
        body: request('INCOMING', 'DECLINED'),
      }));
    await setup(allRoutes, `/requests/${REQ}`, { backend });
    await fireEvent.press(await screen.findByTestId('request-decline'));
    await fireEvent.press(await screen.findByTestId('request-block'));
    const declines = backend.calls.filter((c) => c.path.endsWith('/decline'));
    expect(declines.map((c) => c.body)).toEqual([
      { block: false, report: false },
      { block: true, report: true },
    ]);
    expect(backend.calls.some((c) => /^\/payment-(quotes|orders)/.test(c.path))).toBe(false);
  });

  it('the creator cancels an open request and never sees a pay button', async () => {
    const backend = new FakeBackend()
      .on(`GET /payment-requests/${REQ}`, () => ({ status: 200, body: request('OUTGOING') }))
      .on(`POST /payment-requests/${REQ}/cancel`, () => ({
        status: 200,
        body: request('OUTGOING', 'CANCELLED'),
      }));
    await setup(allRoutes, `/requests/${REQ}`, { backend });
    expect(await screen.findByText(/APCM 1111 2222 3333 4444/)).toBeTruthy();
    expect(screen.queryByTestId('request-pay')).toBeNull();
    await fireEvent.press(screen.getByTestId('request-cancel'));
    expect(backend.calls.some((c) => c.path === `/payment-requests/${REQ}/cancel`)).toBe(true);
  });

  it('creates a request with an Idempotency-Key, to the account chosen on the card', async () => {
    const backend = new FakeBackend()
      .on('GET /ap-card', () => ({ status: 200, body: card }))
      .on('POST /payment-requests', () => ({ status: 201, body: request('OUTGOING') }))
      .on(`GET /payment-requests/${REQ}`, () => ({ status: 200, body: request('OUTGOING') }));
    await setup(allRoutes, '/requests/new', { backend });
    await fireEvent.changeText(
      await screen.findByTestId('request-payer'),
      'APCM 1234 5678 9012 3480',
    );
    await fireEvent.changeText(screen.getByTestId('request-amount'), '2 500');
    await fireEvent.changeText(screen.getByTestId('request-reason'), 'Part du taxi');
    await fireEvent.press(screen.getByTestId('request-send'));
    expect(await screen.findByTestId('request-cancel')).toBeTruthy();
    const call = backend.calls.find((c) => c.method === 'POST' && c.path === '/payment-requests')!;
    expect(call.body).toEqual({
      payer_account_number: 'APCM1234567890123480',
      payee_account_id: ACCOUNT,
      amount_minor: '2500',
      currency: 'XAF',
      reason: 'Part du taxi',
    });
    expect(call.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

import { fireEvent, screen } from 'expo-router/testing-library';
import type { ProximityRadio, RadioState } from '../lib/radio';
import { ACCOUNT_ID, FakeBackend } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const MINE = '77777777-7777-4777-8777-777777777777';
const THEIRS = '66666666-6666-4666-8666-666666666666';
const MY_REF = 'PX0123456789ABCDEFGHJK';
const NEAR_REF = 'PXAAAAAAAAAAAAAAAAAAAA';
const FAR_REF = 'PXBBBBBBBBBBBBBBBBBBBB';

const card = {
  channels: {
    quick_pay: true,
    payment_requests: false,
    qr_receive: true,
    proximity: true,
    proximity_ble: true,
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

function session(id: string, over: Record<string, unknown> = {}) {
  return {
    session_id: id,
    channel: 'BLE',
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

/** A radio that records what the app asks and lets the test play what the phone hears. */
class FakeRadio implements ProximityRadio {
  advertised: string[] = [];
  stops = 0;
  permissionAsked = 0;
  hear: ((payload: string, deviceId: string, rssi: number | null) => void) | null = null;
  constructor(
    private current: RadioState,
    private afterPermission: RadioState = 'ready',
  ) {}
  async state() {
    return this.current;
  }
  async requestPermission() {
    this.permissionAsked += 1;
    this.current = this.afterPermission;
    return this.current;
  }
  async advertise(payload: string) {
    this.advertised.push(payload);
  }
  async scan(on: (payload: string, deviceId: string, rssi: number | null) => void) {
    this.hear = on;
  }
  async stop() {
    this.stops += 1;
  }
}

function backend() {
  return new FakeBackend()
    .on('GET /ap-card', () => ({ status: 200, body: card }))
    .on('POST /proximity-sessions', () => ({
      status: 201,
      body: { ...session(MINE), reference: MY_REF, qr_payload: null },
    }))
    .on(`GET /proximity-sessions/${MINE}`, () => ({ status: 200, body: session(MINE) }))
    .on('POST /proximity-sessions/join', () => ({
      status: 200,
      body: session(THEIRS, {
        status: 'PAIRED',
        side: 'JOINER',
        partner: { display_name: 'Awa N.', account_kind: 'PERSONAL', role: null },
      }),
    }))
    .on(`GET /proximity-sessions/${THEIRS}`, () => ({
      status: 200,
      body: session(THEIRS, {
        status: 'PAIRED',
        side: 'JOINER',
        partner: { display_name: 'Awa N.', account_kind: 'PERSONAL', role: null },
      }),
    }))
    .on(`POST /proximity-sessions/${MINE}/cancel`, () => ({
      status: 200,
      body: session(MINE, { status: 'CANCELLED' }),
    }));
}

describe('nearby over Bluetooth (ADR-0021)', () => {
  it('publishes only the reference, lists the phones heard, and pairs with the one picked', async () => {
    const radio = new FakeRadio('ready');
    const api = backend();
    await setup(allRoutes, '/nearby', { backend: api, radio });
    await fireEvent.press(await screen.findByTestId('nearby-radio'));
    expect(await screen.findByText(/Recherche des téléphones/)).toBeTruthy();
    const open = api.calls.find((c) => c.method === 'POST' && c.path === '/proximity-sessions')!;
    expect(open.body).toEqual({ channel: 'BLE', account_id: ACCOUNT_ID });
    expect(radio.advertised).toEqual([`AP1:${MY_REF}`]);

    // Our own echo and foreign payloads are ignored; two AP phones are listed, nearest first.
    radio.hear!(`AP1:${MY_REF}`, 'self', -30);
    radio.hear!('hello', 'junk', -20);
    radio.hear!(`AP1:${FAR_REF}`, 'far', -80);
    radio.hear!(`AP1:${NEAR_REF}`, 'near', -45);
    expect(await screen.findByTestId('radio-peer-1')).toBeTruthy();
    expect(screen.queryByTestId('radio-peer-2')).toBeNull();

    // An explicit choice; the name is only shown once the server paired the two.
    expect(screen.queryByText('Awa N.')).toBeNull();
    await fireEvent.press(screen.getByTestId('radio-peer-0'));
    expect(await screen.findByText('Awa N.')).toBeTruthy();
    const join = api.calls.find((c) => c.path === '/proximity-sessions/join')!;
    expect(join.body).toEqual({ reference: NEAR_REF, account_id: ACCOUNT_ID });
    expect(api.calls.some((c) => c.path === `/proximity-sessions/${MINE}/cancel`)).toBe(true);
    expect(radio.stops).toBeGreaterThan(0);
    expect(api.calls.some((c) => /^\/payment-(quotes|orders)/.test(c.path))).toBe(false);
  });

  it('without Bluetooth in this build, offers the QR and the AP code, and opens no session', async () => {
    const api = backend();
    await setup(allRoutes, '/nearby/radio', { backend: api });
    expect(await screen.findByText(/pas disponible sur ce téléphone/)).toBeTruthy();
    expect(screen.queryByTestId('radio-allow')).toBeNull();
    expect(screen.getByTestId('radio-use-qr')).toBeTruthy();
    expect(screen.getByTestId('radio-fallback')).toBeTruthy();
    expect(api.calls.some((c) => c.path.startsWith('/proximity-sessions'))).toBe(false);
  });

  it('asks the permission only when the person taps, then starts', async () => {
    const radio = new FakeRadio('unauthorized');
    const api = backend();
    await setup(allRoutes, '/nearby/radio', { backend: api, radio });
    expect(await screen.findByText(/accès au Bluetooth est refusé/)).toBeTruthy();
    expect(radio.permissionAsked).toBe(0);
    await fireEvent.press(screen.getByTestId('radio-allow'));
    expect(await screen.findByText(/Recherche des téléphones/)).toBeTruthy();
    expect(radio.permissionAsked).toBe(1);
    expect(radio.advertised).toEqual([`AP1:${MY_REF}`]);
  });

  it('hides the Bluetooth entry while the server keeps it closed', async () => {
    const api = new FakeBackend().on('GET /ap-card', () => ({
      status: 200,
      body: { ...card, channels: { ...card.channels, proximity_ble: false } },
    }));
    await setup(allRoutes, '/nearby', { backend: api });
    expect(await screen.findByTestId('nearby-show')).toBeTruthy();
    expect(screen.queryByTestId('nearby-radio')).toBeNull();
  });
});

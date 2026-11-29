import { fireEvent, screen, waitFor } from 'expo-router/testing-library';
import { FakeBackend, ORG_ID, POINT_ID, TILL_ID, till } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

describe('linking this phone and the till', () => {
  it('links the phone with the code from the customer app and creates its own passkey', async () => {
    const backend = new FakeBackend().on('GET /agent-tills', () => ({
      status: 200,
      body: { tills: [] },
    }));
    const ctx = await setup(allRoutes, '/', { backend, signedIn: false });
    expect(
      await screen.findByText('SIMULATION : aucun argent réel, partenaires simulés'),
    ).toBeTruthy();
    await fireEvent.press(await screen.findByTestId('go-link'));
    await fireEvent.changeText(await screen.findByTestId('link-code'), 'ABCDE-FGHJK');
    await fireEvent.press(screen.getByTestId('link-submit'));
    expect(await screen.findByText('Mes points agents')).toBeTruthy();

    expect(backend.callsTo('POST /auth/device-links/redeem')[0]!.body).toEqual({
      code: 'ABCDE-FGHJK',
    });
    const reg = backend.callsTo('POST /auth/passkeys/register')[0]!;
    expect(reg.headers['Authorization']).toBe('Bearer link-token');
    expect(reg.body).toMatchObject({ challenge_id: 'r1', device_name: 'AURELIUS PAY Agent' });
    expect(ctx.passkey.creates).toBe(1);
    expect(ctx.services.api.session.accessToken).toBe('access');
    // Only the CASH locations are agent points.
    expect(screen.getByText('Point Akwa')).toBeTruthy();
    expect(screen.queryByText('Boutique')).toBeNull();
  });

  it('refuses a code meant for the Business portal and an unknown code', async () => {
    const backend = new FakeBackend().on('POST /auth/device-links/redeem', () => ({
      status: 200,
      body: { link_token: 't', audience: 'BUSINESS', expires_at: new Date().toISOString() },
    }));
    const ctx = await setup(allRoutes, '/link', { backend, signedIn: false });
    await fireEvent.changeText(await screen.findByTestId('link-code'), 'ABCDE-FGHJK');
    await fireEvent.press(screen.getByTestId('link-submit'));
    expect(await screen.findByText(/destiné au portail Entreprise/)).toBeTruthy();
    expect(backend.callsTo('POST /auth/passkeys/register')).toHaveLength(0);
    expect(ctx.passkey.creates).toBe(0);

    backend.on('POST /auth/device-links/redeem', () => backend.error('NOT_FOUND', 404));
    await fireEvent.press(screen.getByTestId('link-submit'));
    expect(await screen.findByText(/inconnu, expiré ou déjà utilisé/)).toBeTruthy();
  });

  it('goes back to the open till after a restart', async () => {
    await setup(allRoutes, '/');
    expect(await screen.findByText('Ma caisse')).toBeTruthy();
    expect(await screen.findByText('Point Akwa · Agent Akwa SARL')).toBeTruthy();
    expect(screen.getByText('70 000 FCFA')).toBeTruthy();
    expect(screen.getByText('Dépôts (1)')).toBeTruthy();
  });

  it('opens a till with the opening count at the chosen point', async () => {
    const backend = new FakeBackend().on('GET /agent-tills', () => ({
      status: 200,
      body: { tills: [] },
    }));
    await setup(allRoutes, '/points', { backend });
    await fireEvent.press(await screen.findByTestId(`point-${POINT_ID}`));
    await fireEvent.changeText(await screen.findByTestId('opening-count'), '50 000');
    backend.on('GET /agent-tills', () => ({ status: 200, body: { tills: [till()] } }));
    await fireEvent.press(screen.getByTestId('open-till'));
    expect(await screen.findByText('Ma caisse')).toBeTruthy();
    expect(backend.callsTo('POST /agent-tills')[0]!.body).toEqual({
      agent_point_id: POINT_ID,
      opening_count_minor: '50000',
    });
    expect(backend.callsTo(`GET /organizations/${ORG_ID}/locations`)).toHaveLength(1);
  });

  it('closes the till with the closing count; the server computes the variance', async () => {
    const backend = new FakeBackend();
    await setup(allRoutes, '/count?kind=CLOSING', { backend });
    await fireEvent.changeText(await screen.findByTestId('count-amount'), '69000');
    await fireEvent.press(screen.getByTestId('count-submit'));
    expect(await screen.findByText('-1 000 FCFA')).toBeTruthy();
    expect(screen.getByText('La caisse est fermée.')).toBeTruthy();
    expect(backend.callsTo(`POST /agent-tills/${TILL_ID}/counts`)[0]!.body).toEqual({
      kind: 'CLOSING',
      counted_minor: '69000',
    });
    backend.on('GET /agent-tills', () => ({ status: 200, body: { tills: [] } }));
    await fireEvent.press(screen.getByTestId('count-done'));
    expect(await screen.findByText('Mes points agents')).toBeTruthy();
  });

  it('refuses to close while a withdrawal is in progress, with the reason', async () => {
    const backend = new FakeBackend().on(`POST /agent-tills/${TILL_ID}/counts`, () =>
      backend.error('CONFLICT', 409, { reason: 'WITHDRAWAL_IN_PROGRESS' }),
    );
    await setup(allRoutes, '/count?kind=CLOSING', { backend });
    await fireEvent.changeText(await screen.findByTestId('count-amount'), '70000');
    await fireEvent.press(screen.getByTestId('count-submit'));
    expect(await screen.findByText(/Termine les retraits en cours/)).toBeTruthy();
  });

  it.each([
    ['offline', () => 'offline' as const, 'state-offline'],
    ['denied', (b: FakeBackend) => b.error('PERMISSION_DENIED', 403), 'state-denied'],
    ['error', (b: FakeBackend) => b.error('INTERNAL_ERROR', 500), 'state-error'],
    ['loading', () => 'hang' as const, 'state-loading'],
  ])('the till screen shows the %s state', async (_name, reply, testId) => {
    const backend = new FakeBackend();
    backend.on('GET /agent-tills', () => reply(backend));
    await setup(allRoutes, '/till', { backend });
    await waitFor(() => expect(screen.getByTestId(testId)).toBeTruthy());
  });

  it('signs out from the points screen', async () => {
    const backend = new FakeBackend();
    const ctx = await setup(allRoutes, '/points', { backend });
    await fireEvent.press(await screen.findByTestId('logout'));
    expect(await screen.findByText('AURELIUS PAY Agent')).toBeTruthy();
    expect(ctx.services.api.session.accessToken).toBeNull();
    expect(backend.callsTo('POST /auth/logout')).toHaveLength(1);
  });
});

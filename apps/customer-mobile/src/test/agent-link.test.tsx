import { fireEvent, screen } from 'expo-router/testing-library';
import { FakeBackend } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

describe('agent phone link', () => {
  it('creates a one-time code for the agent app', async () => {
    const backend = new FakeBackend().on('POST /auth/device-links', () => ({
      status: 201,
      body: {
        device_link_id: 'l1',
        code: 'ABCDE-FGHJK',
        audience: 'AGENT',
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      },
    }));
    await setup(allRoutes, '/account', { backend });
    await fireEvent.press(await screen.findByTestId('agent-link'));
    expect(await screen.findByText('Téléphone agent')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('link-create'));
    expect(await screen.findByText('ABCDE-FGHJK')).toBeTruthy();
    expect(backend.calls.find((c) => c.path === '/auth/device-links')!.body).toEqual({
      audience: 'AGENT',
    });
  });
});

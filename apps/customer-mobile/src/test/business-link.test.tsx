import { fireEvent, screen } from 'expo-router/testing-library';
import { FakeBackend } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const link = {
  device_link_id: 'l1',
  code: 'K7M2Q-9XT4H',
  audience: 'BUSINESS',
  expires_at: '2026-11-29T10:05:00Z',
};

describe('connect the Business portal', () => {
  it('shows a one-time code after a press, and a new one on request', async () => {
    const backend = new FakeBackend().on('POST /auth/device-links', () => ({
      status: 201,
      body: link,
    }));
    await setup(allRoutes, '/account/business-link', { backend });
    expect(screen.queryByTestId('link-code')).toBeNull();
    await fireEvent.press(screen.getByTestId('link-create'));
    expect((await screen.findByTestId('link-code')).props.children).toBe('K7M2Q-9XT4H');
    await fireEvent.press(screen.getByTestId('link-create'));
    expect(backend.calls.filter((c) => c.path === '/auth/device-links')).toHaveLength(2);
  });

  it('asks for the passkey again when the last check is too old, then shows the code', async () => {
    let first = true;
    const backend = new FakeBackend().on('POST /auth/device-links', () => {
      if (first) {
        first = false;
        return backend.error('ADDITIONAL_VERIFICATION_REQUIRED', 403);
      }
      return { status: 201, body: link };
    });
    await setup(allRoutes, '/account/business-link', { backend });
    await fireEvent.press(screen.getByTestId('link-create'));
    await fireEvent.press(await screen.findByTestId('link-passkey'));
    expect(await screen.findByTestId('link-code')).toBeTruthy();
    expect(backend.calls.some((c) => c.path === '/auth/passkeys/login')).toBe(true);
  });

  it('is reachable from the account screen', async () => {
    await setup(allRoutes, '/account');
    await fireEvent.press(await screen.findByText('Connecter le portail Business'));
    expect(await screen.findByText('Afficher un code')).toBeTruthy();
  });
});

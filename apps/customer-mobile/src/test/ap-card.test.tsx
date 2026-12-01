import { Share } from 'react-native';
import { fireEvent, screen } from 'expo-router/testing-library';
import { FakeBackend } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const PERSONAL = {
  kind: 'PERSONAL',
  account_id: '11111111-1111-4111-8111-111111111111',
  ap_code: 'APCM1111222233334444',
  ap_code_display: 'APCM 1111 2222 3333 4444',
  display_name: 'Marc Y.',
  currency: 'XAF',
  status: 'ACTIVE',
  can_receive: true,
};
const SHOP = {
  kind: 'BUSINESS',
  account_id: '77777777-7777-4777-8777-777777777777',
  ap_code: 'APCM1234567890123480',
  ap_code_display: 'APCM 1234 5678 9012 3480',
  display_name: 'Boutique Démo',
  currency: 'XAF',
  status: 'ACTIVE',
  can_receive: true,
  organization_id: '88888888-8888-4888-8888-888888888888',
  role: 'OWNER',
};
const channels = {
  quick_pay: true,
  payment_requests: false,
  qr_receive: true,
  proximity: false,
  proximity_ble: false,
  nfc: false,
};

function backendWith(card: object) {
  return new FakeBackend().on('GET /ap-card', () => ({ status: 200, body: card }));
}

describe('AP card', () => {
  it('opens from home and leads Pay to the existing lookup screen, with no nearby button while closed', async () => {
    const backend = backendWith({ channels, receive_accounts: [PERSONAL] });
    await setup(allRoutes, '/home', { backend });
    await fireEvent.press(await screen.findByTestId('action-card'));
    expect(await screen.findByTestId('card-code')).toBeTruthy();
    expect(screen.getByText('APCM 1111 2222 3333 4444')).toBeTruthy();
    expect(screen.queryByTestId('card-nearby')).toBeNull();
    // The card never shows a balance.
    expect(screen.queryByText(/FCFA/)).toBeNull();
    await fireEvent.press(screen.getByTestId('card-pay-id'));
    expect(await screen.findByTestId('account-number')).toBeTruthy();
  });

  it('shows the nearby entry only when the server opens it', async () => {
    const backend = backendWith({
      channels: { ...channels, proximity_ble: true },
      receive_accounts: [PERSONAL],
    });
    await setup(allRoutes, '/card', { backend });
    expect(await screen.findByTestId('card-nearby')).toBeTruthy();
  });

  it('tells the customer when the card is closed by the server', async () => {
    const backend = new FakeBackend().on('GET /ap-card', () => ({
      status: 403,
      body: {
        error: {
          code: 'PERMISSION_DENIED',
          message: 'x',
          correlation_id: 't',
          details: { reason: 'FEATURE_DISABLED', feature: 'quick_pay_enabled' },
        },
      },
    }));
    await setup(allRoutes, '/card', { backend });
    expect(await screen.findByText(/n’est pas disponible pour le moment/)).toBeTruthy();
  });

  it('receives into the personal account or the shop, with the matching code, QR and share text', async () => {
    const share = jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: 'sharedAction', activityType: undefined });
    const backend = backendWith({ channels, receive_accounts: [PERSONAL, SHOP] });
    await setup(allRoutes, '/card/receive', { backend });
    expect(await screen.findByText('APCM 1111 2222 3333 4444')).toBeTruthy();
    expect(screen.getByTestId('receive-card-qr')).toBeTruthy();

    await fireEvent.press(screen.getByTestId(`receive-as-BUSINESS-${SHOP.account_id}`));
    expect(await screen.findByText('APCM 1234 5678 9012 3480')).toBeTruthy();
    expect(screen.getByText('Nom vu par le payeur : Boutique Démo')).toBeTruthy();
    expect(screen.getByText(/Affiche imprimable/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('receive-share'));
    const message = share.mock.calls[0]![0].message!;
    expect(message).toContain('APCM 1234 5678 9012 3480');
    expect(message).toContain('Boutique Démo');
    expect(message).not.toMatch(/FCFA|PIN|\d{6}$/);
    share.mockRestore();
  });

  it('shows the real status and no QR for an account that cannot receive', async () => {
    const backend = backendWith({
      channels,
      receive_accounts: [{ ...PERSONAL, status: 'RESTRICTED', can_receive: false }],
    });
    await setup(allRoutes, '/card/receive', { backend });
    expect(await screen.findByText('Statut : restreint')).toBeTruthy();
    expect(screen.getByText(/ne peut pas recevoir/)).toBeTruthy();
    expect(screen.queryByTestId('receive-card-qr')).toBeNull();
    expect(screen.queryByTestId('receive-share')).toBeNull();
  });

  it('hides the QR when the server closes the receive QR channel', async () => {
    const backend = backendWith({
      channels: { ...channels, qr_receive: false },
      receive_accounts: [PERSONAL],
    });
    await setup(allRoutes, '/card/receive', { backend });
    expect(await screen.findByText(/QR de réception n’est pas disponible/)).toBeTruthy();
    expect(screen.queryByTestId('receive-card-qr')).toBeNull();
  });
});

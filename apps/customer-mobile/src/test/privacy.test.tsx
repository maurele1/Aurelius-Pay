import { fireEvent, screen } from 'expo-router/testing-library';
import { Share } from 'react-native';
import { ACCOUNT_ID, FakeBackend } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const request = (status: string) => ({
  closure_request_id: 'r1',
  account_id: ACCOUNT_ID,
  status,
  reason: null,
  created_at: '2026-11-30T09:00:00Z',
  decided_at: status === 'REQUESTED' ? null : '2026-11-30T10:00:00Z',
});

describe('close my account (TC-G05)', () => {
  it('lists what blocks the closure instead of offering it', async () => {
    const backend = new FakeBackend().on(`GET /accounts/${ACCOUNT_ID}/closure`, () => ({
      status: 200,
      body: {
        account_id: ACCOUNT_ID,
        account_status: 'ACTIVE',
        request: null,
        blockers: ['BALANCE_NOT_ZERO', 'GROUP_MEMBERSHIP'],
      },
    }));
    await setup(allRoutes, '/account/close', { backend });
    expect(await screen.findByTestId('closure-blockers')).toBeTruthy();
    expect(screen.getByText(/Votre solde n’est pas nul/)).toBeTruthy();
    expect(screen.queryByTestId('closure-request')).toBeNull();
  });

  it('asks with the PIN, then shows the pending request and lets it be withdrawn', async () => {
    let state: ReturnType<typeof request> | null = null;
    const backend = new FakeBackend()
      .on(`GET /accounts/${ACCOUNT_ID}/closure`, () => ({
        status: 200,
        body: {
          account_id: ACCOUNT_ID,
          account_status: state?.status === 'REQUESTED' ? 'CLOSURE_REQUESTED' : 'ACTIVE',
          request: state,
          blockers: [],
        },
      }))
      .on(`POST /accounts/${ACCOUNT_ID}/closure`, () => {
        state = request('REQUESTED');
        return { status: 201, body: state };
      })
      .on(`POST /accounts/${ACCOUNT_ID}/closure/cancel`, () => {
        state = request('CANCELLED');
        return { status: 200, body: state };
      });
    await setup(allRoutes, '/account/close', { backend });
    await fireEvent.press(await screen.findByTestId('closure-request'));
    for (const d of '483920') await fireEvent.press(screen.getByText(d));
    expect(await screen.findByTestId('closure-pending')).toBeTruthy();
    const call = backend.calls.find(
      (c) => c.path === `/accounts/${ACCOUNT_ID}/closure` && c.method === 'POST',
    );
    expect(call?.body).toEqual({ pin: '483920' });

    await fireEvent.press(screen.getByTestId('closure-cancel'));
    expect(
      await screen.findByText('Demande retirée. Votre compte est de nouveau actif.'),
    ).toBeTruthy();
  });

  it('is reachable from the account screen', async () => {
    await setup(allRoutes, '/account');
    await fireEvent.press(await screen.findByTestId('close-account'));
    expect(await screen.findByText(/La fermeture est définitive/)).toBeTruthy();
  });
});

describe('my personal data (TC-G05)', () => {
  it('downloads the export through the share sheet', async () => {
    const share = jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: 'sharedAction', activityType: undefined });
    const backend = new FakeBackend()
      .on('GET /privacy/requests', () => ({ status: 200, body: { requests: [] } }))
      .on('GET /privacy/export', () => ({
        status: 200,
        body: { format_version: 1, generated_at: '2026-11-30T09:00:00Z', accounts: [] },
      }));
    await setup(allRoutes, '/account/my-data', { backend });
    await fireEvent.press(await screen.findByTestId('data-export'));
    expect(await screen.findByText('Vos données sont prêtes.')).toBeTruthy();
    expect(share.mock.calls[0]![0]).toMatchObject({
      message: expect.stringContaining('format_version'),
    });
  });

  it('sends an erasure request and shows the answer once given', async () => {
    const requests: unknown[] = [];
    const backend = new FakeBackend()
      .on('GET /privacy/requests', () => ({ status: 200, body: { requests } }))
      .on('POST /privacy/requests', (c) => {
        const body = c.body as { kind: string; details: string };
        requests.unshift({
          id: 'q1',
          reference: 'DR-ABCDEFGHJK',
          kind: body.kind,
          details: body.details,
          status: 'ANSWERED',
          answer: 'Préférences effacées',
          created_at: '2026-11-30T09:00:00Z',
          decided_at: '2026-11-30T10:00:00Z',
        });
        return { status: 201, body: requests[0] };
      });
    await setup(allRoutes, '/account/my-data', { backend });
    await fireEvent.press(await screen.findByTestId('kind-ERASURE'));
    await fireEvent.changeText(screen.getByTestId('data-details'), 'Effacer mes préférences');
    await fireEvent.press(screen.getByTestId('data-send'));
    expect(await screen.findByText('Réponse : Préférences effacées')).toBeTruthy();
    const call = backend.calls.find((c) => c.method === 'POST' && c.path === '/privacy/requests');
    expect(call?.body).toEqual({ kind: 'ERASURE', details: 'Effacer mes préférences' });
  });
});

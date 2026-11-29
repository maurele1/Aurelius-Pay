import { fireEvent, screen, waitFor } from 'expo-router/testing-library';
import type { ComponentType } from 'react';
import AccountScreen from '../../app/account/index';
import Devices from '../../app/account/devices';
import LimitsScreen from '../../app/account/limits';
import History from '../../app/history/index';
import Home from '../../app/home';
import Receive from '../../app/receive';
import ReceiptScreen from '../../app/receipt/[orderId]';
import Recipient from '../../app/send/index';
import BackupCodes from '../../app/signup/backup-codes';
import { ACCOUNT_ID, FakeBackend, ORDER_ID } from './fake-backend';
import { setup } from './render';

interface Case {
  name: string;
  routes: Record<string, ComponentType>;
  url: string;
  /** The request whose answer decides the screen's state. */
  route: string;
  /** An answer that means "nothing to show", or null when the screen has no empty state. */
  empty: unknown;
  /** Text visible once ready. */
  ready: RegExp;
}

const cases: Case[] = [
  {
    name: 'home',
    routes: { home: Home },
    url: '/home',
    route: 'GET /accounts',
    empty: { accounts: [] },
    ready: /Solde disponible/,
  },
  {
    name: 'receive',
    routes: { receive: Receive },
    url: '/receive',
    route: 'GET /accounts',
    empty: { accounts: [] },
    ready: /APCM 1111 2222 3333 4444/,
  },
  {
    name: 'history',
    routes: { 'history/index': History },
    url: '/history',
    route: `GET /accounts/${ACCOUNT_ID}/activity`,
    empty: { items: [], next_cursor: null },
    ready: /De Paul B\./,
  },
  {
    name: 'send (favorites)',
    routes: { 'send/index': Recipient },
    url: '/send',
    route: 'GET /favorites',
    empty: { favorites: [] },
    ready: /Maman/,
  },
  {
    name: 'receipt',
    routes: { 'receipt/[orderId]': ReceiptScreen },
    url: `/receipt/${ORDER_ID}`,
    route: `GET /payment-orders/${ORDER_ID}/receipt`,
    empty: null,
    ready: /Reçu de paiement/,
  },
  {
    name: 'limits',
    routes: { 'account/limits': LimitsScreen },
    url: '/account/limits',
    route: `GET /accounts/${ACCOUNT_ID}/limits`,
    empty: null,
    ready: /Valeurs provisoires/,
  },
  {
    name: 'devices',
    routes: { 'account/devices': Devices },
    url: '/account/devices',
    route: 'GET /devices',
    empty: { devices: [] },
    ready: /Cet appareil/,
  },
  {
    name: 'account',
    routes: { 'account/index': AccountScreen },
    url: '/account',
    route: 'GET /accounts',
    empty: { accounts: [] },
    ready: /APCM 1111/,
  },
  {
    name: 'backup codes',
    routes: { 'signup/backup-codes': BackupCodes },
    url: '/signup/backup-codes',
    route: 'POST /security/backup-codes',
    empty: null,
    ready: /ABCD-EFGH/,
  },
];

describe.each(cases)('$name screen states', ({ routes, url, route, empty, ready }) => {
  const backend = () => new FakeBackend();

  it('shows the SIMULATION banner and its content once loaded', async () => {
    await setup(routes, url, { backend: backend() });
    expect(await screen.findByText(ready)).toBeTruthy();
    expect(screen.getByTestId('simulation-banner')).toBeTruthy();
  });

  it('loading', async () => {
    await setup(routes, url, { backend: backend().on(route, () => 'hang') });
    expect(await screen.findByTestId('state-loading')).toBeTruthy();
  });

  it('offline', async () => {
    await setup(routes, url, { backend: backend().on(route, () => 'offline') });
    expect(await screen.findByTestId('state-offline')).toBeTruthy();
    expect(screen.getByText(/Pas de connexion/)).toBeTruthy();
  });

  it('access denied', async () => {
    const b = backend();
    await setup(routes, url, { backend: b.on(route, () => b.error('PERMISSION_DENIED', 403)) });
    expect(await screen.findByTestId('state-denied')).toBeTruthy();
  });

  it('error, with a retry that recovers', async () => {
    const b = backend();
    let fail = true;
    const normal = b.routes[route];
    b.on(route, (c) =>
      fail ? b.error('INTERNAL_ERROR', 500) : normal ? normal(c) : { status: 404 },
    );
    await setup(routes, url, { backend: b });
    expect(await screen.findByTestId('state-error')).toBeTruthy();
    fail = false;
    const retry = screen.getAllByRole('button', { name: 'Réessayer' })[0]!;
    await fireEvent.press(retry);
    expect(await screen.findByText(ready)).toBeTruthy();
  });

  if (empty !== null) {
    it('empty', async () => {
      await setup(routes, url, {
        backend: backend().on(route, () => ({ status: 200, body: empty })),
      });
      await waitFor(() => expect(screen.getAllByTestId('state-empty').length).toBeGreaterThan(0));
    });
  }
});

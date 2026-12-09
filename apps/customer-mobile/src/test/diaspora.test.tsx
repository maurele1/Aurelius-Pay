import { fireEvent, screen } from 'expo-router/testing-library';
import type { ActivityItem, InboundTransfer } from '../api/client';
import { ACCOUNT_ID, FakeBackend, incoming } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const IN_ID = '77777777-7777-4777-8777-777777777777';
const TOPUP_ID = '66666666-6666-4666-8666-666666666666';

const received: InboundTransfer = {
  inbound_transfer_id: IN_ID,
  reference: 'IN-ABCDEF123456',
  sender_name: 'Jean-Paul M.',
  sender_country: 'FR',
  purpose: 'FAMILY_SUPPORT',
  source_currency: 'EUR',
  source_amount_minor: '10000',
  fx_rate: '655.957',
  currency: 'XAF',
  received_minor: '65595',
  credited_at: new Date().toISOString(),
  simulation: true,
};

function backend() {
  return new FakeBackend()
    .on('GET /inbound-transfers', () => ({ status: 200, body: { inbound_transfers: [received] } }))
    .on(`GET /inbound-transfers/${IN_ID}`, () => ({ status: 200, body: received }))
    .on('GET /funding-methods', () => ({
      status: 200,
      body: {
        country: 'CM',
        funding_methods: ['MTN_MOMO', 'CARD'].map((method) => ({
          method,
          provider_name: null,
          simulation: true,
        })),
      },
    }));
}

describe('from abroad (diaspora screens)', () => {
  it('opens the card top-up from "Envoyer au Cameroun"', async () => {
    await setup(allRoutes, '/home', { backend: backend() });
    await fireEvent.press(await screen.findByTestId('action-diaspora'));
    expect(await screen.findByText('Envoyer au Cameroun')).toBeTruthy();
    expect(screen.getByText('Payer la facture d’un proche')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('diaspora-topup'));
    // The card is chosen: no paying number to type.
    expect(await screen.findByTestId('topup-amount')).toBeTruthy();
    expect(screen.queryByTestId('topup-phone')).toBeNull();
  });

  it('shows money received from abroad with both currencies and the partner rate', async () => {
    await setup(allRoutes, '/diaspora', { backend: backend() });
    await fireEvent.press(await screen.findByTestId('diaspora-received'));
    await fireEvent.press(await screen.findByTestId(`inbound-${IN_ID}`));
    expect(await screen.findByTestId('inbound-received')).toBeTruthy();
    expect(screen.getByText('Jean-Paul M. (FR)')).toBeTruthy();
    expect(screen.getByText('1 EUR = 655.957 XAF')).toBeTruthy();
    expect(screen.getByText('Soutien familial')).toBeTruthy();
    expect(screen.getByText('IN-ABCDEF123456')).toBeTruthy();
  });

  it('history shows top-ups, transfers from abroad and card chargebacks', async () => {
    const items: ActivityItem[] = [
      {
        ...incoming,
        activity_id: `in:${IN_ID}`,
        kind: 'INBOUND_TRANSFER',
        amount_minor: '65595',
        principal_minor: '65595',
        counterparty: { display_name: 'Jean-Paul M.', account_number_masked: null },
        inbound_transfer_id: IN_ID,
        inbound: {
          source_currency: 'EUR',
          source_amount_minor: '10000',
          fx_rate: '655.957',
          sender_country: 'FR',
        },
      },
      {
        ...incoming,
        activity_id: `in:${TOPUP_ID}`,
        kind: 'TOPUP',
        counterparty: { display_name: 'ORANGE_MONEY', account_number_masked: '+237•••••12' },
        wallet_topup_id: TOPUP_ID,
      },
      {
        ...incoming,
        activity_id: 'out:55555555-5555-4555-8555-555555555555',
        direction: 'OUT',
        kind: 'CARD_CHARGEBACK',
        counterparty: { display_name: 'CARD', account_number_masked: null },
        wallet_topup_id: TOPUP_ID,
      },
    ];
    const b = backend().on(`GET /accounts/${ACCOUNT_ID}/activity`, () => ({
      status: 200,
      body: { items, next_cursor: null },
    }));
    await setup(allRoutes, '/history', { backend: b });
    expect(await screen.findByText('De Jean-Paul M. · depuis l’étranger')).toBeTruthy();
    expect(screen.getByText(/au taux du partenaire/)).toBeTruthy();
    expect(screen.getByText('Recharge · Orange Money')).toBeTruthy();
    expect(screen.getByText('Paiement par carte contesté')).toBeTruthy();
    await fireEvent.press(screen.getByTestId(`activity-in:${IN_ID}`));
    expect(await screen.findByTestId('inbound-received')).toBeTruthy();
  });
});

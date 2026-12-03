import { fireEvent, screen } from 'expo-router/testing-library';
import type { Dispute } from '../api/client';
import { FakeBackend, ORDER_ID } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

function dispute(patch: Partial<Dispute>): Dispute {
  return {
    dispute_id: '99999999-9999-4999-8999-999999999999',
    reference: 'DS-ABCDEF1234',
    category: 'DUPLICATE_PAYMENT',
    status: 'OPEN',
    opened_via: 'CUSTOMER',
    cash_operation_id: null,
    operation_status: null,
    payment_order_id: ORDER_ID,
    account_restricted: false,
    agent_point_id: null,
    occurred_at: null,
    currency: 'XAF',
    amount_minor: '10110',
    receipt_reference: null,
    assigned_team: 'OPERATIONS',
    funds_reserved: false,
    automatic_refund: false,
    evidence: [],
    created_at: new Date().toISOString(),
    ...patch,
  };
}

describe('problems with a payment (spec ch. 23)', () => {
  it('opens a case from the receipt, with the order and no promised refund', async () => {
    const backend = new FakeBackend().on('POST /disputes', () => ({
      status: 201,
      body: dispute({}),
    }));
    await setup(allRoutes, `/receipt/${ORDER_ID}`, { backend });
    await fireEvent.press(await screen.findByTestId('report-problem'));
    // A transfer offers neither "bill not reconciled" nor "service not provided".
    expect(await screen.findByTestId('problem-DUPLICATE_PAYMENT')).toBeTruthy();
    expect(screen.getByTestId('problem-UNEXPECTED_FEES')).toBeTruthy();
    expect(screen.queryByTestId('problem-BILL_NOT_RECONCILED')).toBeNull();
    expect(screen.queryByTestId('problem-SERVICE_NOT_PROVIDED')).toBeNull();

    await fireEvent.press(screen.getByTestId('problem-DUPLICATE_PAYMENT'));
    await fireEvent.changeText(screen.getByTestId('problem-note'), 'Parti deux fois');
    await fireEvent.press(screen.getByTestId('problem-send'));
    expect(await screen.findByTestId('problem-opened')).toBeTruthy();
    expect(screen.getByText(/DS-ABCDEF1234/)).toBeTruthy();
    expect(screen.getAllByText(/n’est pas automatique/).length).toBeGreaterThan(0);

    const call = backend.calls.find((c) => c.method === 'POST' && c.path === '/disputes');
    expect(call?.body).toEqual({
      category: 'DUPLICATE_PAYMENT',
      payment_order_id: ORDER_ID,
      description: 'Parti deux fois',
    });
  });

  it('"my account is used by someone else" says that payments stop at once', async () => {
    const backend = new FakeBackend().on('POST /disputes', () => ({
      status: 201,
      body: dispute({
        category: 'ACCOUNT_COMPROMISED',
        payment_order_id: null,
        currency: null,
        amount_minor: null,
        account_restricted: true,
      }),
    }));
    await setup(allRoutes, '/account', { backend });
    await fireEvent.press(await screen.findByTestId('account-compromised'));
    await fireEvent.changeText(
      await screen.findByTestId('compromised-note'),
      'Un paiement inconnu ce matin',
    );
    await fireEvent.press(screen.getByTestId('compromised-send'));
    expect(await screen.findByTestId('problem-opened')).toBeTruthy();
    expect(screen.getByText(/les paiements depuis votre compte sont arrêtés/)).toBeTruthy();
    const call = backend.calls.find((c) => c.method === 'POST' && c.path === '/disputes');
    expect(call?.body).toEqual({
      category: 'ACCOUNT_COMPROMISED',
      description: 'Un paiement inconnu ce matin',
    });
  });
});

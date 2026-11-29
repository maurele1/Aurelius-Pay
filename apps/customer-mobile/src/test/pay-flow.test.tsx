import { fireEvent, screen } from 'expo-router/testing-library';
import type { InvoiceLookup } from '../api/client';
import { FakeBackend, ORDER_ID, order, quote } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const PIN = '135790';
const LOOKUP_ID = '77777777-7777-4777-8777-777777777777';
const TOKEN = `pl1_${'A'.repeat(22)}.${'b'.repeat(43)}`;

async function pressPin(pin: string) {
  for (const d of pin) await fireEvent.press(screen.getByTestId(`pin-key-${d}`));
}

function invoiceLookup(patch: Partial<InvoiceLookup['invoice']> = {}): InvoiceLookup {
  return {
    beneficiary_lookup_id: LOOKUP_ID,
    display_name: 'Clinique Démo',
    account_number_masked: 'APCM •••• 9911',
    currency: 'XAF',
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    invoice: {
      invoice_id: '88888888-8888-4888-8888-888888888888',
      kind: 'BILL',
      category: 'HEALTH',
      reference: 'DOSSIER-77',
      label: 'DOSSIER-77',
      issuer: {
        display_name: 'Clinique Démo',
        account_number_masked: 'APCM •••• 9911',
        verification: 'BILLER_CONFIRMED',
      },
      currency: 'XAF',
      amount_minor: '15000',
      paid_minor: '0',
      remaining_minor: '15000',
      allow_partial: false,
      due_date: null,
      expires_at: null,
      status: 'OPEN',
      payable: true,
      simulation: true,
      ...patch,
    },
  };
}

function billBackend(lookup = invoiceLookup()) {
  return new FakeBackend()
    .on('GET /billers', () => ({
      status: 200,
      body: {
        billers: [
          {
            biller_id: '99999999-9999-4999-8999-999999999999',
            code: 'SIM_HEALTH',
            display_name: 'Clinique Démo',
            category: 'HEALTH',
            confirms_payments: true,
            simulation: true,
          },
        ],
      },
    }))
    .on('POST /invoice-lookups', () => ({ status: 201, body: lookup }))
    .on('POST /payment-quotes', () => ({
      status: 201,
      body: { ...quote, operation_type: 'BILL_PAYMENT', principal_minor: '15000' },
    }))
    .on(`POST /payment-orders/${ORDER_ID}/authorizations`, () => ({
      status: 201,
      body: { ...order('COMPLETED'), operation_type: 'BILL_PAYMENT' },
    }));
}

describe('pay a bill', () => {
  it('finds the bill by reference, pays what is due with the quote and the PIN', async () => {
    const backend = billBackend();
    await setup(allRoutes, '/pay', { backend });
    await fireEvent.press(await screen.findByTestId('pay-bills'));
    await fireEvent.press(await screen.findByTestId('biller-SIM_HEALTH'));
    expect(screen.getByText(/SIMULÉ/)).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('reference'), 'dossier-77');
    await fireEvent.press(screen.getByTestId('find-invoice'));

    expect(await screen.findByTestId('invoice-issuer')).toBeTruthy();
    expect(screen.getByText('Montant confirmé par le facturier.')).toBeTruthy();
    expect(screen.getByText(/pas le détail du dossier/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('pay-invoice'));

    // The amount is what remains, and cannot be changed when partial payment is not allowed.
    const amount = await screen.findByTestId('amount');
    expect(amount.props.value).toBe('15000');
    expect(amount.props.editable).toBe(false);
    await fireEvent.press(screen.getByTestId('get-quote'));
    await fireEvent.press(await screen.findByTestId('confirm'));
    await pressPin(PIN);
    expect(await screen.findByText('Paiement envoyé')).toBeTruthy();
    // A biller is not a favorite.
    expect(screen.queryByText('Ajouter aux favoris')).toBeNull();

    const lookupCall = backend.calls.find((c) => c.path === '/invoice-lookups')!;
    expect(lookupCall.body).toEqual({
      biller_id: '99999999-9999-4999-8999-999999999999',
      reference: 'dossier-77',
    });
    const quoteCall = backend.calls.find((c) => c.path === '/payment-quotes')!;
    expect(quoteCall.body).toMatchObject({
      beneficiary_lookup_id: LOOKUP_ID,
      amount_minor: '15000',
    });
  });

  it('lets the payer change the amount when partial payment is allowed', async () => {
    await setup(allRoutes, '/pay', {
      backend: billBackend(invoiceLookup({ allow_partial: true, category: 'SCHOOL' })),
    });
    await fireEvent.press(await screen.findByTestId('pay-bills'));
    await fireEvent.press(await screen.findByTestId('biller-SIM_HEALTH'));
    await fireEvent.changeText(screen.getByTestId('reference'), 'MATRICULE-1');
    await fireEvent.press(screen.getByTestId('find-invoice'));
    await fireEvent.press(await screen.findByTestId('pay-invoice'));
    expect((await screen.findByTestId('amount')).props.editable).toBe(true);
  });

  it('shows a bill that is already paid without a pay button', async () => {
    await setup(allRoutes, '/pay', {
      backend: billBackend(
        invoiceLookup({
          status: 'PAID',
          paid_minor: '15000',
          remaining_minor: '0',
          payable: false,
        }),
      ),
    });
    await fireEvent.press(await screen.findByTestId('pay-bills'));
    await fireEvent.press(await screen.findByTestId('biller-SIM_HEALTH'));
    await fireEvent.changeText(screen.getByTestId('reference'), 'LOYER-2026-11');
    await fireEvent.press(screen.getByTestId('find-invoice'));
    expect(await screen.findByText('Cette facture est déjà payée.')).toBeTruthy();
    expect(screen.queryByTestId('pay-invoice')).toBeNull();
  });

  it('says when no bill matches the reference', async () => {
    const backend = billBackend();
    backend.on('POST /invoice-lookups', () => backend.error('NOT_FOUND', 404));
    await setup(allRoutes, '/pay', { backend });
    await fireEvent.press(await screen.findByTestId('pay-bills'));
    await fireEvent.press(await screen.findByTestId('biller-SIM_HEALTH'));
    await fireEvent.changeText(screen.getByTestId('reference'), 'UNKNOWN-1');
    await fireEvent.press(screen.getByTestId('find-invoice'));
    expect(await screen.findByText('Aucune facture ne correspond à cette référence.')).toBeTruthy();
  });
});

describe('payment links', () => {
  it('opens a pasted link (no debit), then shows the request of a verified organization', async () => {
    const backend = billBackend(
      invoiceLookup({
        kind: 'SALE',
        category: 'SALE',
        reference: 'S-ABC123',
        label: 'Vente comptoir',
        simulation: false,
        issuer: {
          display_name: 'Épicerie · Akwa',
          account_number_masked: 'APCM •••• 1234',
          verification: 'ISSUED_BY_VERIFIED_ORGANIZATION',
        },
      }),
    );
    await setup(allRoutes, '/pay', { backend });
    await fireEvent.changeText(await screen.findByTestId('payment-link'), 'https://x.example/pay');
    await fireEvent.press(screen.getByTestId('open-link'));
    expect(await screen.findByText(/pas un lien de paiement/)).toBeTruthy();
    expect(backend.calls.some((c) => c.path === '/invoice-lookups')).toBe(false);

    await fireEvent.changeText(
      screen.getByTestId('payment-link'),
      `aurelius:pay?v=1&link=${TOKEN}`,
    );
    await fireEvent.press(screen.getByTestId('open-link'));
    expect(await screen.findByText(/établissement vérifié/)).toBeTruthy();
    expect(backend.calls.find((c) => c.path === '/invoice-lookups')!.body).toEqual({
      payment_link: TOKEN,
    });
    // Opening the link created no quote, no order and no authorization.
    expect(
      backend.calls.filter((c) => /payment-quotes|payment-orders|verify-transaction/.test(c.path)),
    ).toEqual([]);
  });

  it('explains an expired link', async () => {
    const backend = billBackend();
    backend.on('POST /invoice-lookups', () => ({
      status: 409,
      body: {
        error: {
          code: 'CONFLICT',
          message: 'expired',
          correlation_id: 't',
          details: { reason: 'LINK_EXPIRED' },
        },
      },
    }));
    await setup(allRoutes, '/pay', { backend });
    await fireEvent.changeText(await screen.findByTestId('payment-link'), TOKEN);
    await fireEvent.press(screen.getByTestId('open-link'));
    expect(await screen.findByText(/Ce lien de paiement a expiré/)).toBeTruthy();
  });
});

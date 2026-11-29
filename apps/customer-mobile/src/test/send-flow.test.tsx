import { fireEvent, screen } from 'expo-router/testing-library';
import { FakeBackend, ORDER_ID, PAYEE_NUMBER, order, quote } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const PIN = '135790';

async function pressPin(pin: string) {
  for (const d of pin) await fireEvent.press(screen.getByTestId(`pin-key-${d}`));
}

/** Recipient → amount → review → PIN; returns once the PIN pad is shown. */
async function reachPin(backend: FakeBackend) {
  const ctx = await setup(allRoutes, '/send', { backend });
  await fireEvent.changeText(await screen.findByTestId('account-number'), PAYEE_NUMBER);
  await fireEvent.press(screen.getByTestId('search'));
  await fireEvent.changeText(await screen.findByTestId('amount'), '10 000');
  await fireEvent.press(screen.getByTestId('get-quote'));
  expect(await screen.findByText(/Vérifie le paiement/)).toBeTruthy();
  await fireEvent.press(screen.getByTestId('confirm'));
  expect(await screen.findByTestId('pin-key-1')).toBeTruthy();
  return ctx;
}

describe('send flow', () => {
  it('pays with the server quote, the PIN once and the passkey, then shows the result', async () => {
    const backend = new FakeBackend();
    const ctx = await setup(allRoutes, '/send', { backend });
    await fireEvent.changeText(await screen.findByTestId('account-number'), PAYEE_NUMBER);
    await fireEvent.press(screen.getByTestId('search'));
    expect(await screen.findByText(/Awa N\./)).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('amount'), '10 000');
    await fireEvent.press(screen.getByTestId('get-quote'));

    // Review shows what the server computed: fee, each tax, total, fictional pricing notice.
    expect(await screen.findByText('10 110 FCFA')).toBeTruthy();
    expect(screen.getByText('Taxe FICTIONAL_TAX_ON_FEE')).toBeTruthy();
    expect(screen.getByText(/fictifs/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('confirm'));
    await pressPin(PIN);
    expect(await screen.findByText('Paiement envoyé')).toBeTruthy();

    const calls = backend.calls;
    const quoteCall = calls.find((c) => c.path === '/payment-quotes')!;
    expect(quoteCall.body).toEqual({
      payer_account_id: expect.any(String),
      beneficiary_lookup_id: expect.any(String),
      amount_minor: '10000',
      currency: 'XAF',
    });
    for (const path of [
      '/payment-quotes',
      '/payment-orders',
      `/payment-orders/${ORDER_ID}/authorizations`,
    ]) {
      expect(calls.find((c) => c.path === path)!.headers['Idempotency-Key']).toMatch(
        /^[0-9a-f-]{36}$/,
      );
    }
    const auth = calls.find((c) => c.path.endsWith('/authorizations'))!.body as Record<
      string,
      unknown
    >;
    expect(auth).toEqual({
      quote_hash: quote.quote_hash,
      challenge_id: expect.any(String),
      pin_verification_token: 'pvt-token',
      device_assertion: expect.objectContaining({ type: 'public-key' }),
    });
    expect(ctx.passkey.gets).toBe(1);

    // The PIN went to verify-transaction only, once, and is nowhere on screen.
    const withPin = calls.filter((c) => JSON.stringify(c.body ?? '').includes(PIN));
    expect(withPin.map((c) => c.path)).toEqual(['/security/pin/verify-transaction']);
    expect(JSON.stringify(screen.toJSON())).not.toContain(PIN);
  });

  it('a payment sent to review is shown as being checked, never as failed', async () => {
    const backend = new FakeBackend().on(`POST /payment-orders/${ORDER_ID}/authorizations`, () => ({
      status: 202,
      body: order('AWAITING_REVIEW'),
    }));
    await reachPin(backend);
    await pressPin(PIN);
    expect(await screen.findByText('Paiement en vérification')).toBeTruthy();
    expect(screen.getByText(/Ce n'est pas un échec/)).toBeTruthy();
    expect(screen.queryByText('Paiement refusé')).toBeNull();
  });

  it('no answer to the authorization: outcome unknown, then read from the server', async () => {
    const backend = new FakeBackend().on(
      `POST /payment-orders/${ORDER_ID}/authorizations`,
      () => 'offline',
    );
    await reachPin(backend);
    await pressPin(PIN);
    expect(await screen.findByText(/peut-être pas fini/)).toBeTruthy();
    expect(screen.queryByText('Paiement refusé')).toBeNull();
    await fireEvent.press(screen.getByTestId('check-status'));
    expect(await screen.findByText('Paiement envoyé')).toBeTruthy();
  });

  it('a refusal by the server is shown with its reason', async () => {
    const backend = new FakeBackend();
    backend.on(`POST /payment-orders/${ORDER_ID}/authorizations`, () =>
      backend.error('INSUFFICIENT_FUNDS', 422),
    );
    await reachPin(backend);
    await pressPin(PIN);
    expect(await screen.findByText('Paiement refusé')).toBeTruthy();
    expect(screen.getByText(/Solde insuffisant/)).toBeTruthy();
  });

  it('a wrong PIN stays on the PIN pad with a message and asks no passkey', async () => {
    const backend = new FakeBackend();
    backend.on('POST /security/pin/verify-transaction', () => backend.error('PIN_INVALID', 422));
    const ctx = await reachPin(backend);
    await pressPin('000000');
    expect(await screen.findByText('Code PIN incorrect.')).toBeTruthy();
    expect(screen.getByTestId('pin-key-1')).toBeTruthy();
    expect(ctx.passkey.gets).toBe(0);
    expect(backend.calls.some((c) => c.path.endsWith('/authorizations'))).toBe(false);
  });

  it('step-up: a fresh passkey login, then the PIN again', async () => {
    const backend = new FakeBackend();
    let first = true;
    backend.on(`POST /payment-orders/${ORDER_ID}/authorizations`, () => {
      if (!first) return { status: 201, body: order('COMPLETED') };
      first = false;
      return backend.error('ADDITIONAL_VERIFICATION_REQUIRED', 403);
    });
    await reachPin(backend);
    await pressPin(PIN);
    await fireEvent.press(await screen.findByTestId('step-up'));
    expect(backend.calls.some((c) => c.path === '/auth/passkeys/login')).toBe(true);
    await pressPin(PIN);
    expect(await screen.findByText('Paiement envoyé')).toBeTruthy();
    const keys = backend.calls
      .filter((c) => c.path.endsWith('/authorizations'))
      .map((c) => c.headers['Idempotency-Key']);
    expect(new Set(keys).size).toBe(2); // a new proof is a new request
  });

  it('an expired quote cannot be confirmed; a new quote is offered', async () => {
    const backend = new FakeBackend().on('POST /payment-quotes', () => ({
      status: 201,
      body: { ...quote, expires_at: new Date(Date.now() - 1000).toISOString() },
    }));
    await setup(allRoutes, '/send', { backend });
    await fireEvent.changeText(await screen.findByTestId('account-number'), PAYEE_NUMBER);
    await fireEvent.press(screen.getByTestId('search'));
    await fireEvent.changeText(await screen.findByTestId('amount'), '10000');
    await fireEvent.press(screen.getByTestId('get-quote'));
    expect(await screen.findByText('Ce devis a expiré.')).toBeTruthy();
    expect(screen.queryByTestId('confirm')).toBeNull();
    expect(screen.getByTestId('new-quote')).toBeTruthy();
  });

  it('a mistyped number is caught on the phone, before any lookup', async () => {
    const backend = new FakeBackend();
    await setup(allRoutes, '/send', { backend });
    await fireEvent.changeText(await screen.findByTestId('account-number'), 'APCM1234567890123481');
    await fireEvent.press(screen.getByTestId('search'));
    expect(await screen.findByText(/mal saisi/)).toBeTruthy();
    expect(backend.calls.some((c) => c.path === '/beneficiary-lookups')).toBe(false);
  });

  it('decimals are refused for XAF', async () => {
    const backend = new FakeBackend();
    await setup(allRoutes, '/send', { backend });
    await fireEvent.changeText(await screen.findByTestId('account-number'), PAYEE_NUMBER);
    await fireEvent.press(screen.getByTestId('search'));
    await fireEvent.changeText(await screen.findByTestId('amount'), '100,50');
    await fireEvent.press(screen.getByTestId('get-quote'));
    expect(await screen.findByText(/sans décimales/)).toBeTruthy();
    expect(backend.calls.some((c) => c.path === '/payment-quotes')).toBe(false);
  });
});

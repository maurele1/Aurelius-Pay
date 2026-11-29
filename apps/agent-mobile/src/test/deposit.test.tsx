import { fireEvent, screen } from 'expo-router/testing-library';
import {
  CUSTOMER_NUMBER,
  deposit,
  depositQuote,
  FakeBackend,
  QUOTE_ID,
  TILL_ID,
} from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const PIN = '246810';

async function pressPin(pin: string) {
  for (const d of pin) await fireEvent.press(screen.getByTestId(`pin-key-${d}`));
}

/** Till → number and amount → quote → cash counted; returns once the PIN pad is shown. */
async function reachPin(backend: FakeBackend) {
  const ctx = await setup(allRoutes, '/till', { backend });
  await fireEvent.press(await screen.findByTestId('go-deposit'));
  await fireEvent.changeText(
    await screen.findByTestId('deposit-number'),
    'apcm 1234 5678 9012 3480',
  );
  await fireEvent.changeText(screen.getByTestId('deposit-amount'), '20 000');
  await fireEvent.press(screen.getByTestId('deposit-quote'));
  expect(await screen.findByTestId('recipient-name')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('cash-counted'));
  expect(await screen.findByTestId('pin-key-1')).toBeTruthy();
  return ctx;
}

describe('cash deposit', () => {
  it("credits the customer with the operator's own PIN and this phone's passkey", async () => {
    const backend = new FakeBackend();
    const ctx = await setup(allRoutes, '/till', { backend });
    await fireEvent.press(await screen.findByTestId('go-deposit'));
    await fireEvent.changeText(
      await screen.findByTestId('deposit-number'),
      'apcm 1234 5678 9012 3480',
    );
    await fireEvent.changeText(screen.getByTestId('deposit-amount'), '20 000');
    await fireEvent.press(screen.getByTestId('deposit-quote'));

    // The quote: the verified short name and masked number, the cash to receive, the commission.
    expect(await screen.findByText('Awa N.')).toBeTruthy();
    expect(screen.getByText('APCM •••• 3480')).toBeTruthy();
    expect(screen.getByText('100 FCFA')).toBeTruthy();
    expect(screen.getByText(/fictifs/)).toBeTruthy();
    expect(screen.getByText(/Vérifie ce nom avec le client/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('cash-counted'));
    expect(await screen.findByText(/Ne demande jamais celui du client/)).toBeTruthy();
    await pressPin(PIN);
    expect(await screen.findByText('Dépôt crédité')).toBeTruthy();
    expect(screen.getByText('DP-ABCDEF1234')).toBeTruthy();

    expect(backend.callsTo('POST /cash-deposit-quotes')[0]!.body).toEqual({
      till_id: TILL_ID,
      account_number: CUSTOMER_NUMBER,
      amount_minor: '20000',
    });
    const post = backend.callsTo('POST /cash-operations')[0]!;
    expect(post.body).toEqual({
      kind: 'DEPOSIT',
      cash_deposit_quote_id: QUOTE_ID,
      quote_hash: depositQuote.quote_hash,
      challenge_id: expect.any(String),
      pin_verification_token: 'pvt-token',
      device_assertion: expect.objectContaining({ type: 'public-key' }),
      cash_counted: true,
    });
    for (const route of ['POST /cash-deposit-quotes', 'POST /cash-operations']) {
      expect(backend.callsTo(route)[0]!.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    }
    expect(ctx.passkey.gets).toBe(1);
    // The PIN went to its verification only, once, and is nowhere on screen.
    const withPin = backend.calls.filter((c) => JSON.stringify(c.body ?? '').includes(PIN));
    expect(withPin.map((c) => c.path)).toEqual([
      `/cash-deposit-quotes/${QUOTE_ID}/pin-verifications`,
    ]);
    expect(JSON.stringify(screen.toJSON())).not.toContain(PIN);
  });

  it('refuses a mistyped account number before asking the server', async () => {
    await setup(allRoutes, '/till');
    await fireEvent.press(await screen.findByTestId('go-deposit'));
    await fireEvent.changeText(await screen.findByTestId('deposit-number'), 'APCM1234567890123481');
    await fireEvent.changeText(screen.getByTestId('deposit-amount'), '20000');
    expect(screen.getByText('Ce numéro est incomplet ou mal saisi.')).toBeTruthy();
    expect(screen.getByTestId('deposit-quote').props.accessibilityState).toMatchObject({
      disabled: true,
    });
  });

  it('after a lost answer, sends the same deposit again with the same key, never a new one (TC-C08)', async () => {
    let answer: 'offline' | 'ok' = 'offline';
    const backend = new FakeBackend().on('POST /cash-operations', () =>
      answer === 'offline' ? 'offline' : { status: 201, body: deposit },
    );
    await reachPin(backend);
    await pressPin(PIN);
    expect(await screen.findByText(/le dépôt est peut-être fait/)).toBeTruthy();
    // No PIN pad: a new PIN would make a second request.
    expect(screen.queryByTestId('pin-key-1')).toBeNull();
    answer = 'ok';
    await fireEvent.press(screen.getByTestId('deposit-resend'));
    expect(await screen.findByText('Dépôt crédité')).toBeTruthy();
    const posts = backend.callsTo('POST /cash-operations');
    expect(posts).toHaveLength(2);
    expect(posts[1]!.headers['Idempotency-Key']).toBe(posts[0]!.headers['Idempotency-Key']);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
    expect(backend.callsTo(`POST /cash-deposit-quotes/${QUOTE_ID}/pin-verifications`)).toHaveLength(
      1,
    );
  });

  it('shows a wrong PIN and the reason of a refusal (float too low)', async () => {
    const backend = new FakeBackend().on(
      `POST /cash-deposit-quotes/${QUOTE_ID}/pin-verifications`,
      () => backend.error('PIN_INVALID', 401),
    );
    await reachPin(backend);
    await pressPin(PIN);
    expect(await screen.findByText('Code PIN incorrect.')).toBeTruthy();
    expect(backend.callsTo('POST /cash-operations')).toHaveLength(0);

    backend
      .on(`POST /cash-deposit-quotes/${QUOTE_ID}/pin-verifications`, () => ({
        status: 201,
        body: {
          cash_deposit_quote_id: QUOTE_ID,
          quote_hash: depositQuote.quote_hash,
          challenge_id: '99999999-9999-4999-8999-999999999999',
          pin_verification_token: 'pvt-token',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          options: { challenge: 'c' },
        },
      }))
      .on('POST /cash-operations', () =>
        backend.error('AGENT_UNAVAILABLE', 422, { reason: 'AGENT_FLOAT' }),
      );
    await pressPin(PIN);
    expect(await screen.findByText(/float électronique de l’agent est insuffisant/)).toBeTruthy();
  });

  it('asks for a new quote when the quote expired', async () => {
    const backend = new FakeBackend().on('POST /cash-operations', () =>
      backend.error('QUOTE_EXPIRED', 422),
    );
    await reachPin(backend);
    await pressPin(PIN);
    expect(await screen.findByTestId('deposit-quote')).toBeTruthy();
  });

  it('shows the screens in English', async () => {
    await setup(allRoutes, '/till', { language: 'en' });
    expect(await screen.findByText('My till')).toBeTruthy();
    expect(screen.getByText('SIMULATION: no real money, simulated partners')).toBeTruthy();
  });
});

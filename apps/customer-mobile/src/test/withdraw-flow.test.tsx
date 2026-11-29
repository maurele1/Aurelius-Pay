import { fireEvent, screen } from 'expo-router/testing-library';
import type { Withdrawal, WithdrawalQuote } from '../api/client';
import { ACCOUNT_ID, FakeBackend } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const PIN = '135790';
const POINT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const QUOTE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CODE = '48151623';

async function pressPin(pin: string) {
  for (const d of pin) await fireEvent.press(screen.getByTestId(`pin-key-${d}`));
}

const agent = { agent_point_id: POINT_ID, agent_name: 'Agent Akwa SARL', point_name: 'Point Akwa' };

const withdrawalQuote: WithdrawalQuote = {
  cash_withdrawal_quote_id: QUOTE_ID,
  account_id: ACCOUNT_ID,
  agent,
  currency: 'XAF',
  cash_out_minor: '20000',
  principal_minor: '20000',
  fee_minor: '200',
  fee_rule_version: 'FICTIONAL_CASH_WITHDRAWAL_FEE:1',
  taxes: [
    {
      tax_code: 'FICTIONAL_TAX_ON_CASH_WITHDRAWAL_FEE',
      rule_version: 1,
      base: 'FEE',
      amount_minor: '20',
    },
  ],
  tax_total_minor: '20',
  total_debit_minor: '20220',
  customer_pin_required: true,
  quote_hash: 'c'.repeat(64),
  expires_at: new Date(Date.now() + 300_000).toISOString(),
  simulation: true,
};

function withdrawal(status: Withdrawal['status'], patch: Partial<Withdrawal> = {}): Withdrawal {
  return {
    cash_operation_id: OP_ID,
    kind: 'WITHDRAWAL',
    status,
    status_reason: null,
    receipt_number: 'WD-ABCDEF1234',
    agent,
    currency: 'XAF',
    principal_minor: '20000',
    cash_out_minor: '20000',
    fee_minor: '200',
    tax_total_minor: '20',
    code_expires_at: new Date(Date.now() + 600_000).toISOString(),
    accepted_at: null,
    delivery_started_at: null,
    delivery_declared_at: null,
    completed_at: null,
    created_at: new Date().toISOString(),
    simulation: true,
    total_debit_minor: '20220',
    funds_reserved: !['COMPLETED', 'EXPIRED', 'CANCELLED'].includes(status),
    dispute: null,
    ...patch,
  };
}

function cashBackend() {
  let state = withdrawal('FUNDS_RESERVED');
  const backend = new FakeBackend()
    .on('GET /agent-points', () => ({
      status: 200,
      body: {
        agent_points: [
          {
            agent_point_id: POINT_ID,
            organization_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
            agent_name: 'Agent Akwa SARL',
            name: 'Point Akwa',
            address: 'Rue Joss',
            city: 'Douala',
            opening_hours: 'Lun-Sam 8h-19h',
            status: 'ACTIVE',
            services: ['CASH_DEPOSIT', 'CASH_WITHDRAWAL'],
            updated_at: new Date().toISOString(),
            simulation: true,
          },
        ],
      },
    }))
    .on('POST /cash-withdrawal-quotes', () => ({ status: 201, body: withdrawalQuote }))
    .on(`POST /cash-withdrawal-quotes/${QUOTE_ID}/pin-verifications`, () => ({
      status: 201,
      body: {
        cash_withdrawal_quote_id: QUOTE_ID,
        quote_hash: withdrawalQuote.quote_hash,
        challenge_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        pin_verification_token: 'pvt-withdrawal',
        expires_at: new Date(Date.now() + 120_000).toISOString(),
        options: { challenge: 'withdrawal-challenge' },
      },
    }))
    .on('POST /cash-operations', () => ({
      status: 201,
      body: {
        ...state,
        withdrawal_code: CODE,
        qr_payload: `aurelius-wd:v1:${OP_ID}:${CODE}`,
      },
    }))
    .on(`GET /cash-operations/${OP_ID}`, () => ({ status: 200, body: state }))
    .on(`POST /cash-operations/${OP_ID}/cancel`, () => {
      state = withdrawal('CANCELLED', { status_reason: 'CUSTOMER_CANCELLED' });
      return { status: 200, body: state };
    })
    .on('POST /disputes', () => {
      state = withdrawal('DISPUTED', {
        dispute: { dispute_id: 'f', reference: 'DS-ABCDEF1234' },
      });
      return { status: 201, body: { dispute_id: 'f', reference: 'DS-ABCDEF1234' } };
    });
  return {
    backend,
    set: (s: Withdrawal) => {
      state = s;
    },
  };
}

/** Home → point → amount → quote → PIN pad. */
async function reachPin(backend: FakeBackend) {
  const ctx = await setup(allRoutes, '/home', { backend });
  await fireEvent.press(await screen.findByTestId('action-withdraw'));
  await fireEvent.press(await screen.findByTestId(`agent-point-${POINT_ID}`));
  await fireEvent.changeText(await screen.findByTestId('withdraw-amount'), '20 000');
  await fireEvent.press(screen.getByTestId('withdraw-quote'));
  expect(await screen.findByText('20 220 FCFA')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('confirm'));
  expect(await screen.findByTestId('pin-key-1')).toBeTruthy();
  return ctx;
}

describe('cash withdrawal (customer app)', () => {
  it('reserves with the PIN and the passkey, then shows the code and its QR once', async () => {
    const { backend } = cashBackend();
    const ctx = await reachPin(backend);
    await pressPin(PIN);
    expect(await screen.findByText('En attente à l’agent')).toBeTruthy();
    expect(screen.getByTestId('withdrawal-code').props.children).toBe('4815 1623');
    expect(screen.getByTestId('qr-payload').props.children).toBe(`aurelius-wd:v1:${OP_ID}:${CODE}`);
    expect(screen.getByText(/Ce code ne sera plus affiché/)).toBeTruthy();

    expect(backend.calls.find((c) => c.path === '/cash-withdrawal-quotes')!.body).toEqual({
      account_id: ACCOUNT_ID,
      agent_point_id: POINT_ID,
      amount_minor: '20000',
    });
    const post = backend.calls.find((c) => c.path === '/cash-operations')!;
    expect(post.body).toEqual({
      kind: 'WITHDRAWAL',
      cash_withdrawal_quote_id: QUOTE_ID,
      quote_hash: withdrawalQuote.quote_hash,
      challenge_id: expect.any(String),
      pin_verification_token: 'pvt-withdrawal',
      device_assertion: expect.objectContaining({ type: 'public-key' }),
    });
    expect(post.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(ctx.passkey.gets).toBe(1);
    const withPin = backend.calls.filter((c) => JSON.stringify(c.body ?? '').includes(PIN));
    expect(withPin.map((c) => c.path)).toEqual([
      `/cash-withdrawal-quotes/${QUOTE_ID}/pin-verifications`,
    ]);
  });

  it('cancels before the handover; the funds are released', async () => {
    const { backend } = cashBackend();
    await reachPin(backend);
    await pressPin(PIN);
    await fireEvent.press(await screen.findByTestId('withdraw-cancel'));
    expect(await screen.findByText('Retrait annulé')).toBeTruthy();
    expect(screen.queryByTestId('withdrawal-code')).toBeNull();
    expect(screen.queryByTestId('withdraw-cancel')).toBeNull();
  });

  it('a lost answer resends the same request; the code cannot be shown again', async () => {
    const { backend } = cashBackend();
    let lost = true;
    backend.on('POST /cash-operations', () =>
      lost
        ? 'offline'
        : {
            status: 201,
            body: { ...withdrawal('FUNDS_RESERVED'), withdrawal_code: null, qr_payload: null },
          },
    );
    await reachPin(backend);
    await pressPin(PIN);
    expect(await screen.findByText(/ton retrait est peut-être réservé/)).toBeTruthy();
    lost = false;
    await fireEvent.press(screen.getByTestId('withdraw-resend'));
    expect(await screen.findByText(/Le code ne peut plus être affiché/)).toBeTruthy();
    const posts = backend.calls.filter((c) => c.path === '/cash-operations');
    expect(posts).toHaveLength(2);
    expect(posts[1]!.headers['Idempotency-Key']).toBe(posts[0]!.headers['Idempotency-Key']);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
  });

  it('reports cash not received after the handover started; the funds stay reserved', async () => {
    const { backend, set } = cashBackend();
    set(withdrawal('DELIVERY_IN_PROGRESS'));
    await setup(allRoutes, `/withdraw/${OP_ID}`, { backend });
    expect(await screen.findByText('Remise en cours')).toBeTruthy();
    expect(screen.queryByTestId('withdraw-cancel')).toBeNull();
    await fireEvent.press(screen.getByTestId('not-received'));
    await fireEvent.changeText(screen.getByTestId('report-note'), "L'agent est parti sans payer");
    await fireEvent.press(screen.getByTestId('report-send'));
    expect(await screen.findByText(/Dossier DS-ABCDEF1234 ouvert/)).toBeTruthy();
    expect(backend.calls.find((c) => c.path === '/disputes')!.body).toEqual({
      category: 'CASH_NOT_RECEIVED',
      cash_operation_id: OP_ID,
      description: "L'agent est parti sans payer",
    });
  });

  it('refuses a point without an open till with the reason', async () => {
    const { backend } = cashBackend();
    backend.on('POST /cash-withdrawal-quotes', () => ({
      status: 422,
      body: { error: { code: 'AGENT_UNAVAILABLE', details: { reason: 'NO_OPEN_TILL' } } },
    }));
    await setup(allRoutes, '/home', { backend });
    await fireEvent.press(await screen.findByTestId('action-withdraw'));
    await fireEvent.press(await screen.findByTestId(`agent-point-${POINT_ID}`));
    await fireEvent.changeText(await screen.findByTestId('withdraw-amount'), '20000');
    await fireEvent.press(screen.getByTestId('withdraw-quote'));
    expect(await screen.findByText(/n'a pas de caisse ouverte/)).toBeTruthy();
  });

  it('the deposit screen shows the account number and the points, never asks for the PIN', async () => {
    const { backend } = cashBackend();
    await setup(allRoutes, '/home', { backend });
    await fireEvent.press(await screen.findByTestId('action-deposit'));
    expect(await screen.findByText('APCM 1111 2222 3333 4444')).toBeTruthy();
    expect(screen.getByText(/Ne donne jamais ton code PIN à un agent/)).toBeTruthy();
    expect(await screen.findByText('Point Akwa')).toBeTruthy();
  });

  it('opens a withdrawal from the history', async () => {
    const { backend } = cashBackend();
    backend.on(`GET /accounts/${ACCOUNT_ID}/activity`, () => ({
      status: 200,
      body: {
        items: [
          {
            activity_id: `cash:${OP_ID}`,
            direction: 'OUT',
            kind: 'CASH_WITHDRAWAL',
            state: 'PENDING',
            status_reason: null,
            order_id: null,
            cash_operation_id: OP_ID,
            currency: 'XAF',
            amount_minor: '20220',
            principal_minor: '20000',
            fee_minor: '200',
            tax_total_minor: '20',
            counterparty: { display_name: 'Point Akwa', account_number_masked: null },
            occurred_at: new Date().toISOString(),
            simulation: true,
          },
        ],
        next_cursor: null,
      },
    }));
    await setup(allRoutes, '/history', { backend });
    await fireEvent.press(await screen.findByTestId(`activity-cash:${OP_ID}`));
    expect(await screen.findByText('Mon retrait')).toBeTruthy();
    // Away from the confirmation, the code is not there any more.
    expect(screen.queryByTestId('withdrawal-code')).toBeNull();
  });
});

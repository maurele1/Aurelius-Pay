import type { DepositQuote, Deposit, Till, Withdrawal } from '../api/client';

export interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

type Reply = { status: number; body?: unknown } | 'offline' | 'hang';
type Handler = (call: Call) => Reply;

export const ORG_ID = '11111111-1111-4111-8111-111111111111';
export const POINT_ID = '22222222-2222-4222-8222-222222222222';
export const TILL_ID = '33333333-3333-4333-8333-333333333333';
export const QUOTE_ID = '44444444-4444-4444-8444-444444444444';
export const DEPOSIT_ID = '55555555-5555-4555-8555-555555555555';
export const WITHDRAWAL_ID = '66666666-6666-4666-8666-666666666666';
/** A valid number (check digits computed with the server rule). */
export const CUSTOMER_NUMBER = 'APCM1234567890123480';

export function till(patch: Partial<Till> = {}): Till {
  return {
    till_id: TILL_ID,
    organization_id: ORG_ID,
    agent_point_id: POINT_ID,
    currency: 'XAF',
    status: 'OPEN',
    operated_by_me: true,
    expected_cash_minor: '70000',
    deposits: { count: 1, cash_in_minor: '20000' },
    withdrawals: { count: 0, cash_out_minor: '0' },
    counts: [],
    opened_at: new Date().toISOString(),
    closed_at: null,
    ...patch,
  };
}

export const depositQuote: DepositQuote = {
  cash_deposit_quote_id: QUOTE_ID,
  till_id: TILL_ID,
  agent_point_id: POINT_ID,
  recipient: { display_name: 'Awa N.', account_number_masked: 'APCM •••• 3480' },
  currency: 'XAF',
  principal_minor: '20000',
  fee_minor: '0',
  fee_rule_version: 'FICTIONAL_CASH_DEPOSIT_FEE:1',
  taxes: [],
  tax_total_minor: '0',
  cash_in_minor: '20000',
  recipient_credit_minor: '20000',
  commission_minor: '100',
  customer_pin_required: false,
  quote_hash: 'a'.repeat(64),
  expires_at: new Date(Date.now() + 300_000).toISOString(),
  simulation: true,
};

export const deposit: Deposit = {
  cash_operation_id: DEPOSIT_ID,
  kind: 'DEPOSIT',
  status: 'COMPLETED',
  receipt_number: 'DP-ABCDEF1234',
  agent: { agent_point_id: POINT_ID, agent_name: 'Agent Akwa SARL', point_name: 'Point Akwa' },
  currency: 'XAF',
  principal_minor: '20000',
  fee_minor: '0',
  tax_total_minor: '0',
  cash_in_minor: '20000',
  completed_at: new Date().toISOString(),
  created_at: new Date().toISOString(),
  simulation: true,
  till_id: TILL_ID,
  recipient: depositQuote.recipient,
  commission_minor: '100',
  operated_by_me: true,
};

export function withdrawal(
  status: Withdrawal['status'],
  patch: Partial<Withdrawal> = {},
): Withdrawal {
  const now = new Date().toISOString();
  return {
    cash_operation_id: WITHDRAWAL_ID,
    kind: 'WITHDRAWAL',
    status,
    status_reason: null,
    receipt_number: 'WD-ABCDEF1234',
    agent: deposit.agent,
    currency: 'XAF',
    principal_minor: '20000',
    cash_out_minor: '20000',
    fee_minor: '200',
    tax_total_minor: '20',
    code_expires_at: new Date(Date.now() + 600_000).toISOString(),
    accepted_at: status === 'FUNDS_RESERVED' ? null : now,
    delivery_started_at: null,
    delivery_declared_at: null,
    completed_at: status === 'COMPLETED' ? now : null,
    created_at: now,
    simulation: true,
    till_id: status === 'FUNDS_RESERVED' ? null : TILL_ID,
    customer: { display_name: 'Paul B.', account_number_masked: 'APCM •••• 7777' },
    commission_minor: '100',
    code_attempts_left: 5,
    operated_by_me: status !== 'FUNDS_RESERVED',
    dispute_reference: null,
    ...patch,
  };
}

/**
 * In-memory stand-in for the API, answering like services/api. Each route can be overridden to
 * produce the five screen states (hang = loading, offline, 403, 500, empty).
 */
export class FakeBackend {
  readonly calls: Call[] = [];
  private overrides = new Map<string, Handler>();

  routes: Record<string, Handler> = {
    'POST /auth/refresh': () => ({ status: 200, body: tokens() }),
    'POST /auth/logout': () => ({ status: 204 }),
    'POST /auth/passkeys/login-options': () => ({
      status: 200,
      body: { challenge_id: 'c1', options: { challenge: 'abc' } },
    }),
    'POST /auth/passkeys/login': () => ({ status: 200, body: tokens() }),
    'POST /auth/device-links/redeem': () => ({
      status: 200,
      body: { link_token: 'link-token', audience: 'AGENT', expires_at: later() },
    }),
    'POST /auth/passkeys/registration-options': () => ({
      status: 200,
      body: {
        challenge_id: 'r1',
        options: { challenge: 'reg', rp: { id: 'localhost', name: 'A' } },
      },
    }),
    'POST /auth/passkeys/register': () => ({
      status: 201,
      body: { credential_id: 'cred', session: tokens() },
    }),
    'GET /organizations': () => ({
      status: 200,
      body: {
        organizations: [
          {
            organization_id: ORG_ID,
            legal_name: 'Agent Akwa SARL',
            trade_name: null,
            status: 'ACTIVE',
            my_role: 'CASHIER',
          },
        ],
      },
    }),
    [`GET /organizations/${ORG_ID}/locations`]: () => ({
      status: 200,
      body: {
        locations: [
          {
            location_id: POINT_ID,
            name: 'Point Akwa',
            address: 'Rue Joss',
            city: 'Douala',
            services: ['CASH'],
            status: 'ACTIVE',
            created_at: later(),
            closed_at: null,
            qr_uri: null,
          },
          {
            location_id: '77777777-7777-4777-8777-777777777777',
            name: 'Boutique',
            address: 'Rue Joss',
            city: 'Douala',
            services: ['SALES'],
            status: 'ACTIVE',
            created_at: later(),
            closed_at: null,
            qr_uri: null,
          },
        ],
      },
    }),
    [`GET /agent-points/${POINT_ID}`]: () => ({
      status: 200,
      body: {
        agent_point_id: POINT_ID,
        organization_id: ORG_ID,
        agent_name: 'Agent Akwa SARL',
        name: 'Point Akwa',
        address: 'Rue Joss',
        city: 'Douala',
        opening_hours: null,
        status: 'ACTIVE',
        services: ['CASH_DEPOSIT', 'CASH_WITHDRAWAL'],
        updated_at: later(),
        simulation: true,
      },
    }),
    'GET /agent-tills': () => ({ status: 200, body: { tills: [till()] } }),
    'POST /agent-tills': () => ({ status: 201, body: till() }),
    [`POST /agent-tills/${TILL_ID}/counts`]: (c) => ({
      status: 201,
      body: {
        count_id: '88888888-8888-4888-8888-888888888888',
        till_id: TILL_ID,
        kind: (c.body as { kind: string }).kind,
        counted_minor: (c.body as { counted_minor: string }).counted_minor,
        expected_minor: '70000',
        variance_minor: (
          BigInt((c.body as { counted_minor: string }).counted_minor) - 70000n
        ).toString(),
        counted_by_me: true,
        requires_review: false,
        reviewed: false,
        review_note: null,
        created_at: later(),
      },
    }),
    'POST /cash-deposit-quotes': () => ({ status: 201, body: depositQuote }),
    [`POST /cash-deposit-quotes/${QUOTE_ID}/pin-verifications`]: () => ({
      status: 201,
      body: {
        cash_deposit_quote_id: QUOTE_ID,
        quote_hash: depositQuote.quote_hash,
        challenge_id: '99999999-9999-4999-8999-999999999999',
        pin_verification_token: 'pvt-token',
        expires_at: later(),
        options: { challenge: 'deposit-challenge' },
      },
    }),
    'POST /cash-operations': () => ({ status: 201, body: deposit }),
    [`GET /cash-operations/${DEPOSIT_ID}`]: () => ({ status: 200, body: deposit }),
    [`GET /cash-operations/${WITHDRAWAL_ID}`]: () => ({
      status: 200,
      body: withdrawal('FUNDS_RESERVED'),
    }),
    [`GET /agent-points/${POINT_ID}/withdrawals`]: () => ({
      status: 200,
      body: { withdrawals: [withdrawal('FUNDS_RESERVED')] },
    }),
    [`POST /cash-operations/${WITHDRAWAL_ID}/accept`]: () => ({
      status: 200,
      body: withdrawal('ACCEPTED'),
    }),
    [`POST /cash-operations/${WITHDRAWAL_ID}/delivery-start`]: () => ({
      status: 200,
      body: withdrawal('DELIVERY_IN_PROGRESS'),
    }),
    [`POST /cash-operations/${WITHDRAWAL_ID}/delivery-confirm`]: () => ({
      status: 200,
      body: withdrawal('COMPLETED'),
    }),
  };

  /** Replace one route's answer, e.g. on('GET /agent-tills', () => 'offline'). */
  on(route: string, handler: Handler): this {
    this.overrides.set(route, handler);
    return this;
  }

  error(code: string, status: number, details: Record<string, unknown> = {}): Reply {
    return { status, body: { error: { code, message: code, correlation_id: 'test', details } } };
  }

  callsTo(route: string): Call[] {
    return this.calls.filter((c) => `${c.method} ${c.path}` === route);
  }

  fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const path = url.pathname.replace(/^\/v1/, '');
    const method = init?.method ?? 'GET';
    const call: Call = {
      method,
      path,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    this.calls.push(call);
    const key = `${method} ${path}`;
    const handler = this.overrides.get(key) ?? this.routes[key];
    const reply: Reply = handler
      ? handler(call)
      : { status: 404, body: { error: { code: 'NOT_FOUND' } } };
    if (reply === 'offline') throw new TypeError('Network request failed');
    if (reply === 'hang') return new Promise<Response>(() => undefined);
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.body,
    } as Response;
  }) as typeof fetch;
}

function later() {
  return new Date(Date.now() + 600_000).toISOString();
}

function tokens() {
  return {
    session_id: 's1',
    access_token: 'access',
    access_expires_at: later(),
    refresh_token: 'refresh',
    refresh_expires_at: later(),
  };
}

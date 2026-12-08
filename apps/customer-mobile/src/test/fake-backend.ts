import type { ActivityItem, Favorite, Order, Quote } from '../api/client';

export interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

type Reply = { status: number; body?: unknown } | 'offline' | 'hang';
type Handler = (call: Call) => Reply;

export const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
export const ORDER_ID = '22222222-2222-4222-8222-222222222222';
/** A valid number (check digits computed with the server rule). */
export const PAYEE_NUMBER = 'APCM1234567890123480';

export const quote: Quote = {
  quote_id: '33333333-3333-4333-8333-333333333333',
  operation_type: 'INTERNAL_TRANSFER',
  currency: 'XAF',
  payer_account_id: ACCOUNT_ID,
  recipient: { display_name: 'Awa N.', account_number_masked: 'APCM •••• 2314' },
  principal_minor: '10000',
  fee_minor: '100',
  taxes: [{ tax_code: 'FICTIONAL_TAX_ON_FEE', rule_version: 1, base: 'FEE', amount_minor: '10' }],
  tax_total_minor: '10',
  total_debit_minor: '10110',
  recipient_credit_minor: '10000',
  estimated_available_after_minor: '89890',
  quote_hash: 'a'.repeat(64),
  expires_at: new Date(Date.now() + 300_000).toISOString(),
  simulation: true,
} as Quote;

export function order(status: Order['status']): Order {
  return {
    order_id: ORDER_ID,
    status,
    status_reason: null,
    operation_type: 'INTERNAL_TRANSFER',
    currency: 'XAF',
    payer_account_id: ACCOUNT_ID,
    recipient: quote.recipient,
    principal_minor: '10000',
    fee_minor: '100',
    taxes: quote.taxes,
    tax_total_minor: '10',
    total_debit_minor: '10110',
    recipient_credit_minor: '10000',
    invoice_id: null,
    merchant_location_id: null,
    quote_id: quote.quote_id,
    quote_hash: quote.quote_hash,
    quote_expires_at: quote.expires_at,
    created_at: new Date().toISOString(),
    authorized_at: null,
    completed_at: status === 'COMPLETED' ? new Date().toISOString() : null,
    simulation: true,
  };
}

export const favorite: Favorite = {
  favorite_id: '44444444-4444-4444-8444-444444444444',
  nickname: 'Maman',
  display_name: 'Awa N.',
  account_number: PAYEE_NUMBER,
  account_number_masked: 'APCM •••• 2314',
  currency: 'XAF',
  available: true,
  created_at: new Date().toISOString(),
};

export const incoming: ActivityItem = {
  activity_id: `in:${ORDER_ID}`,
  direction: 'IN',
  kind: 'PAYMENT',
  state: 'COMPLETED',
  status_reason: null,
  order_id: null,
  currency: 'XAF',
  amount_minor: '2500',
  principal_minor: '2500',
  fee_minor: null,
  tax_total_minor: null,
  counterparty: { display_name: 'Paul B.', account_number_masked: 'APCM •••• 7777' },
  occurred_at: new Date().toISOString(),
  simulation: true,
};

/**
 * In-memory stand-in for the API, answering like services/api. Each route can be overridden to
 * produce the five screen states (hang = loading, offline, 403, 500, empty).
 */
export class FakeBackend {
  readonly calls: Call[] = [];
  private overrides = new Map<string, Handler>();

  routes: Record<string, Handler> = {
    'GET /countries': () => ({
      status: 200,
      body: {
        countries: [
          { code: 'CM', currency: 'XAF', currency_decimals: 0, time_zone: 'Africa/Douala' },
        ],
      },
    }),
    'POST /auth/refresh': () => ({ status: 200, body: tokens() }),
    'POST /auth/passkeys/login-options': () => ({
      status: 200,
      body: { challenge_id: 'c1', options: { challenge: 'abc' } },
    }),
    'POST /auth/passkeys/login': () => ({ status: 200, body: tokens() }),
    'GET /accounts': () => ({
      status: 200,
      body: {
        accounts: [
          {
            id: ACCOUNT_ID,
            account_number: 'APCM1111222233334444',
            account_number_display: 'APCM 1111 2222 3333 4444',
            country: 'CM',
            currency: 'XAF',
            status: 'ACTIVE',
            kyc_status: 'VERIFIED',
            limits: { status: 'NOT_CONFIGURED' },
            activated_at: new Date().toISOString(),
            created_at: new Date().toISOString(),
          },
        ],
      },
    }),
    [`GET /accounts/${ACCOUNT_ID}/balance`]: () => ({
      status: 200,
      body: {
        account_id: ACCOUNT_ID,
        currency: 'XAF',
        posted_minor: '100000',
        held_minor: '5000',
        available_minor: '95000',
      },
    }),
    [`GET /accounts/${ACCOUNT_ID}/activity`]: () => ({
      status: 200,
      body: { items: [incoming], next_cursor: null },
    }),
    [`GET /accounts/${ACCOUNT_ID}/limits`]: () => ({
      status: 200,
      body: {
        account_id: ACCOUNT_ID,
        currency: 'XAF',
        time_zone: 'Africa/Douala',
        per_operation_max_minor: '500000',
        daily: {
          period_start: '2026-11-29',
          max_minor: '1000000',
          used_minor: '10110',
          remaining_minor: '989890',
        },
        monthly: {
          period_start: '2026-11-01',
          max_minor: '3000000',
          used_minor: '10110',
          remaining_minor: '2989890',
        },
        placeholder: true,
      },
    }),
    [`GET /accounts/${ACCOUNT_ID}/closure`]: () => ({
      status: 200,
      body: { account_id: ACCOUNT_ID, account_status: 'ACTIVE', request: null, blockers: [] },
    }),
    'GET /privacy/requests': () => ({ status: 200, body: { requests: [] } }),
    'GET /favorites': () => ({ status: 200, body: { favorites: [favorite] } }),
    'POST /favorites': () => ({ status: 201, body: favorite }),
    'POST /beneficiary-lookups': () => ({
      status: 201,
      body: {
        beneficiary_lookup_id: '55555555-5555-4555-8555-555555555555',
        display_name: 'Awa N.',
        account_number_masked: 'APCM •••• 2314',
        currency: 'XAF',
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      },
    }),
    'POST /payment-quotes': () => ({ status: 201, body: quote }),
    'POST /payment-orders': () => ({ status: 201, body: order('AWAITING_AUTHORIZATION') }),
    'POST /security/pin/verify-transaction': () => ({
      status: 200,
      body: {
        order_id: ORDER_ID,
        quote_hash: quote.quote_hash,
        challenge_id: '66666666-6666-4666-8666-666666666666',
        pin_verification_token: 'pvt-token',
        expires_at: new Date(Date.now() + 120_000).toISOString(),
        options: { challenge: 'payment-challenge' },
      },
    }),
    [`POST /payment-orders/${ORDER_ID}/authorizations`]: () => ({
      status: 201,
      body: order('COMPLETED'),
    }),
    [`GET /payment-orders/${ORDER_ID}`]: () => ({ status: 200, body: order('COMPLETED') }),
    [`GET /payment-orders/${ORDER_ID}/receipt`]: () => ({
      status: 200,
      body: {
        receipt_type: 'FINAL',
        notice_key: 'receipt.final',
        reference: ORDER_ID,
        status: 'COMPLETED',
        date: new Date().toISOString(),
        payer: { account_number_masked: 'APCM •••• 4444' },
        recipient: quote.recipient,
        currency: 'XAF',
        principal_minor: '10000',
        fee_minor: '100',
        taxes: quote.taxes,
        tax_total_minor: '10',
        total_debit_minor: '10110',
        recipient_credit_minor: '10000',
        channel: 'APP',
        support_reference: ORDER_ID,
        simulation: true,
      },
    }),
    'POST /security/backup-codes': () => ({
      status: 201,
      body: { backup_codes: ['ABCD-EFGH-IJKL-MNOP'] },
    }),
    'GET /devices': () => ({
      status: 200,
      body: {
        devices: [
          {
            id: 'd1',
            device_name: 'AURELIUS PAY',
            created_at: new Date().toISOString(),
            last_used_at: null,
            active_sessions: 1,
            current: true,
          },
        ],
      },
    }),
  };

  /** Replace one route's answer, e.g. on('GET /favorites', () => 'offline'). */
  on(route: string, handler: Handler): this {
    this.overrides.set(route, handler);
    return this;
  }

  error(code: string, status: number): Reply {
    return { status, body: { error: { code, message: code, correlation_id: 'test' } } };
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

function tokens() {
  return {
    session_id: 's1',
    access_token: 'access',
    access_expires_at: new Date(Date.now() + 600_000).toISOString(),
    refresh_token: 'refresh',
    refresh_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  };
}

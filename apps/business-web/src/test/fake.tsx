import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import { Api } from '../api/client';
import type { Passkey } from '../auth/passkey';
import type { Language } from '../i18n';
import { Providers } from '../services';

type Reply = { status: number; body?: unknown; text?: string } | 'offline';
type Handler = (body: unknown) => Reply;

/** Routes every portal test can rely on unless it scripts its own. */
const DEFAULTS: Record<string, Reply> = {
  'GET /countries': {
    status: 200,
    body: {
      countries: [
        { code: 'CM', currency: 'XAF', currency_decimals: 0, time_zone: 'Africa/Douala' },
      ],
    },
  },
};

/** A scripted API: "METHOD /path" → reply. Unlisted routes answer 404 (defaults aside). */
export function fakeApi(routes: Record<string, Handler>) {
  const calls: Array<{ key: string; body: unknown; headers: Record<string, string> }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const key = `${init?.method ?? 'GET'} ${url.replace(/^.*\/v1/, '')}`;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const raw = typeof init?.body === 'string' ? init.body : undefined;
    // JSON bodies are parsed; a text/csv file is kept as the text that was sent.
    const body =
      raw === undefined
        ? undefined
        : headers['Content-Type'] === 'application/json'
          ? (JSON.parse(raw) as unknown)
          : raw;
    calls.push({ key, body, headers });
    const reply = routes[key]?.(body) ??
      DEFAULTS[key] ?? {
        status: 404,
        body: { error: { code: 'NOT_FOUND', message: 'Not found' } },
      };
    if (reply === 'offline') throw new TypeError('Failed to fetch');
    if (reply.text !== undefined) {
      return new Response(reply.text, {
        status: reply.status,
        headers: { 'Content-Type': 'text/csv' },
      });
    }
    return new Response(reply.status === 204 ? null : JSON.stringify(reply.body ?? {}), {
      status: reply.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return { api: new Api('http://portal.test', fetchImpl), calls };
}

export const errorReply = (code: string, status: number): Reply => ({
  status,
  body: { error: { code, message: code, correlation_id: 'test' } },
});

export const tokens = (n = 1) => ({
  status: 200,
  body: {
    session_id: `s${n}`,
    access_token: `access-${n}`,
    access_expires_at: '2026-11-29T10:00:00Z',
    refresh_token: `refresh-${n}`,
    refresh_expires_at: '2026-12-29T10:00:00Z',
  },
});

export function fakePasskey(): Passkey & {
  get: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
} {
  return {
    get: vi.fn(() => Promise.resolve({ id: 'cred', type: 'public-key' })),
    create: vi.fn(() => Promise.resolve({ id: 'cred', type: 'public-key' })),
  };
}

export function renderPage(
  ui: ReactElement,
  api: Api,
  opts: { passkey?: Passkey; language?: Language; appEnv?: string } = {},
) {
  return render(
    <Providers
      services={{ api, passkey: opts.passkey ?? fakePasskey(), appEnv: opts.appEnv ?? 'test' }}
      language={opts.language ?? 'fr'}
    >
      {ui}
    </Providers>,
  );
}

/** Signs the fake API in, as after a passkey login. */
export async function signIn(api: Api) {
  await api.login('c', {});
}

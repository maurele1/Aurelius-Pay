import type { components } from '@aurelius/contracts/api';
import type {
  AuthenticationJSON,
  CreationOptionsJSON,
  RegistrationJSON,
  RequestOptionsJSON,
} from '@aurelius/security/src/passkey';
import { AppError } from './errors';
import type { SessionStore } from './session-store';

type SessionTokens = components['schemas']['SessionTokens'];

export type Auth = 'session' | 'none' | { bearer: string };

export interface RequestOptions {
  body?: unknown;
  auth?: Auth;
  idempotencyKey?: string;
  query?: Record<string, string | number | undefined>;
}

/**
 * HTTP to the API (packages/contracts/openapi.yaml), shared by the mobile apps: the session,
 * its refresh and the passkey login. Every amount stays a string; a PIN only travels in a request
 * body, over HTTPS, and is never stored or logged here.
 */
export class ApiClient {
  private refreshing: Promise<boolean> | null = null;

  constructor(
    private readonly baseUrl: string,
    readonly session: SessionStore,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  protected async send<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const query = Object.entries(opts.query ?? {})
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    const url = `${this.baseUrl}/v1${path}${query ? `?${query}` : ''}`;
    const auth = opts.auth ?? 'session';
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
    if (auth === 'session' && this.session.accessToken) {
      headers['Authorization'] = `Bearer ${this.session.accessToken}`;
    } else if (typeof auth === 'object') {
      headers['Authorization'] = `Bearer ${auth.bearer}`;
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
    } catch {
      throw new AppError('OFFLINE', 0);
    }
    if (res.status === 204) return undefined as T;
    const json = (await res.json().catch(() => null)) as {
      error?: { code: string; details?: Record<string, unknown> };
    } | null;
    if (res.ok) return json as T;
    const code = json?.error?.code ?? 'INTERNAL_ERROR';
    if (res.status === 401 && auth === 'session' && code === 'AUTHENTICATION_REQUIRED') {
      if (await this.refresh()) return this.send<T>(method, path, opts);
      await this.session.clear();
    }
    throw new AppError(code, res.status, json?.error?.details ?? {});
  }

  /** One refresh at a time; a refused refresh ends the session. */
  private refresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      try {
        const token = await this.session.refreshToken();
        if (!token) return false;
        const tokens = await this.send<SessionTokens>('POST', '/auth/refresh', {
          auth: 'none',
          body: { refresh_token: token },
        });
        await this.session.save(tokens);
        return true;
      } catch {
        return false;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** At start-up: a stored refresh token gives a new session without asking for the passkey. */
  async resume(): Promise<boolean> {
    return (await this.session.refreshToken()) ? this.refresh() : false;
  }

  registrationOptions(token: string | null) {
    return this.send<{ challenge_id: string; options: CreationOptionsJSON }>(
      'POST',
      '/auth/passkeys/registration-options',
      token ? { auth: { bearer: token } } : {},
    );
  }
  async registerPasskey(
    token: string | null,
    challengeId: string,
    credential: RegistrationJSON,
    deviceName = 'AURELIUS PAY',
  ) {
    const res = await this.send<{ credential_id: string; session?: SessionTokens }>(
      'POST',
      '/auth/passkeys/register',
      {
        ...(token ? { auth: { bearer: token } } : {}),
        body: { challenge_id: challengeId, credential, device_name: deviceName },
      },
    );
    if (res.session) await this.session.save(res.session);
    return res;
  }
  loginOptions() {
    return this.send<{ challenge_id: string; options: RequestOptionsJSON }>(
      'POST',
      '/auth/passkeys/login-options',
      { auth: 'none' },
    );
  }
  async login(challengeId: string, credential: AuthenticationJSON) {
    const tokens = await this.send<SessionTokens>('POST', '/auth/passkeys/login', {
      auth: 'none',
      body: { challenge_id: challengeId, credential },
    });
    await this.session.save(tokens);
  }
  async logout() {
    try {
      await this.send<void>('POST', '/auth/logout');
    } finally {
      await this.session.clear();
    }
  }
}

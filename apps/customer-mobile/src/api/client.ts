import type { components } from '@aurelius/contracts/api';
import type {
  AuthenticationJSON,
  CreationOptionsJSON,
  RegistrationJSON,
  RequestOptionsJSON,
} from '../auth/passkey';
import { AppError } from './errors';
import type { SessionStore } from './session-store';

export type Schemas = components['schemas'];
export type Account = Schemas['Account'];
export type Balance = Schemas['Balance'];
export type Quote = Schemas['PaymentQuote'];
export type Order = Schemas['PaymentOrder'];
export type Receipt = Schemas['Receipt'];
export type ActivityItem = Schemas['ActivityItem'];
export type ActivityState = Schemas['ActivityState'];
export type Limits = Schemas['AccountLimits'];
export type Favorite = Schemas['Favorite'];
export type Device = Schemas['Device'];
export type RegistrationStatus = Schemas['RegistrationStatus'];
export type Lookup = Schemas['BeneficiaryLookup'];
export type Biller = Schemas['Biller'];
export type InvoiceLookup = Schemas['InvoiceLookup'];
export type PublicInvoice = Schemas['PublicInvoice'];
type SessionTokens = Schemas['SessionTokens'];

export interface TransactionProof {
  order_id: string;
  quote_hash: string;
  challenge_id: string;
  pin_verification_token: string;
  expires_at: string;
  options: RequestOptionsJSON;
}

export interface ActivityFilter {
  direction?: 'IN' | 'OUT';
  state?: ActivityState;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
}

type Auth = 'session' | 'none' | { bearer: string };

interface RequestOptions {
  body?: unknown;
  auth?: Auth;
  idempotencyKey?: string;
  query?: Record<string, string | number | undefined>;
}

/**
 * The API seen from the phone (packages/contracts/openapi.yaml). Every amount stays a string; the
 * PIN only travels in a request body, over HTTPS, and is never stored or logged here.
 */
export class Api {
  private refreshing: Promise<boolean> | null = null;

  constructor(
    private readonly baseUrl: string,
    readonly session: SessionStore,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async send<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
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

  // ---- signup and login (spec ch. 5, 6) ----
  createRegistration(language: 'fr' | 'en', termsVersion: string) {
    return this.send<{ registration_id: string; registration_token: string }>(
      'POST',
      '/registrations',
      {
        auth: 'none',
        body: { language, country: 'CM', terms_version: termsVersion },
      },
    );
  }
  registrationOptions(token: string | null) {
    return this.send<{ challenge_id: string; options: CreationOptionsJSON }>(
      'POST',
      '/auth/passkeys/registration-options',
      token ? { auth: { bearer: token } } : {},
    );
  }
  async registerPasskey(token: string | null, challengeId: string, credential: RegistrationJSON) {
    const res = await this.send<{ credential_id: string; session?: SessionTokens }>(
      'POST',
      '/auth/passkeys/register',
      {
        ...(token ? { auth: { bearer: token } } : {}),
        body: { challenge_id: challengeId, credential, device_name: 'AURELIUS PAY' },
      },
    );
    if (res.session) await this.session.save(res.session);
    return res;
  }
  loginOptions() {
    return this.send<{ challenge_id: string; options: RequestOptionsJSON }>(
      'POST',
      '/auth/passkeys/login-options',
      {
        auth: 'none',
      },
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
  submitIdentity(registrationId: string, identity: Record<string, string>) {
    return this.send<RegistrationStatus>('POST', `/registrations/${registrationId}/identity`, {
      body: identity,
    });
  }
  registrationStatus(registrationId: string) {
    return this.send<RegistrationStatus>('GET', `/registrations/${registrationId}/status`);
  }
  createPin(pin: string, confirmation: string) {
    return this.send<{ pin_set: true }>('POST', '/security/pin', {
      body: { pin, pin_confirmation: confirmation },
    });
  }
  changePin(current: string, next: string, confirmation: string) {
    return this.send<{ pin_changed: true }>('POST', '/security/pin/change', {
      body: { current_pin: current, new_pin: next, new_pin_confirmation: confirmation },
    });
  }
  backupCodes() {
    return this.send<{ backup_codes: string[] }>('POST', '/security/backup-codes');
  }
  startRecovery(accountNumber: string, backupCode: string) {
    return this.send<{ recovery_case_id: string; status: string; recovery_token?: string }>(
      'POST',
      '/recovery-cases',
      { auth: 'none', body: { account_number: accountNumber, backup_code: backupCode } },
    );
  }
  devices() {
    return this.send<{ devices: Device[] }>('GET', '/devices');
  }
  /** One-time code for the Business portal; needs a recent passkey check. */
  createDeviceLink() {
    return this.send<{
      device_link_id: string;
      code: string;
      audience: 'BUSINESS';
      expires_at: string;
    }>('POST', '/auth/device-links');
  }
  revokeDevice(id: string) {
    return this.send<void>('DELETE', `/devices/${id}`);
  }

  // ---- account ----
  accounts() {
    return this.send<{ accounts: Account[] }>('GET', '/accounts');
  }
  balance(accountId: string) {
    return this.send<Balance>('GET', `/accounts/${accountId}/balance`);
  }
  activity(accountId: string, filter: ActivityFilter = {}) {
    return this.send<{ items: ActivityItem[]; next_cursor: string | null }>(
      'GET',
      `/accounts/${accountId}/activity`,
      { query: { ...filter } },
    );
  }
  limits(accountId: string) {
    return this.send<Limits>('GET', `/accounts/${accountId}/limits`);
  }
  favorites() {
    return this.send<{ favorites: Favorite[] }>('GET', '/favorites');
  }
  addFavorite(source: { order_id: string } | { beneficiary_lookup_id: string }) {
    return this.send<Favorite>('POST', '/favorites', { body: source });
  }
  removeFavorite(id: string) {
    return this.send<void>('DELETE', `/favorites/${id}`);
  }

  // ---- payment (spec ch. 7) ----
  lookup(accountNumber: string) {
    return this.send<Lookup>('POST', '/beneficiary-lookups', {
      body: { account_number: accountNumber },
    });
  }
  /** A merchant location's static QR: names the payee only (spec ch. 8). */
  lookupLocation(locationId: string) {
    return this.send<Lookup>('POST', '/beneficiary-lookups', {
      body: { merchant_location_id: locationId },
    });
  }

  // ---- bills and payment requests (spec ch. 9) ----
  billers() {
    return this.send<{ billers: Biller[] }>('GET', '/billers');
  }
  lookupInvoice(billerId: string, reference: string) {
    return this.send<InvoiceLookup>('POST', '/invoice-lookups', {
      body: { biller_id: billerId, reference },
    });
  }
  /** Opening a payment link shows the request; it never debits. */
  openPaymentLink(token: string) {
    return this.send<InvoiceLookup>('POST', '/invoice-lookups', { body: { payment_link: token } });
  }

  quote(
    input: { payerAccountId: string; lookupId: string; amountMinor: string; currency: string },
    idempotencyKey: string,
  ) {
    return this.send<Quote>('POST', '/payment-quotes', {
      idempotencyKey,
      body: {
        payer_account_id: input.payerAccountId,
        beneficiary_lookup_id: input.lookupId,
        amount_minor: input.amountMinor,
        currency: input.currency,
      },
    });
  }
  createOrder(quoteId: string, idempotencyKey: string) {
    return this.send<Order>('POST', '/payment-orders', {
      idempotencyKey,
      body: { quote_id: quoteId },
    });
  }
  order(orderId: string) {
    return this.send<Order>('GET', `/payment-orders/${orderId}`);
  }
  receipt(orderId: string) {
    return this.send<Receipt>('GET', `/payment-orders/${orderId}/receipt`);
  }
  cancelOrder(orderId: string, idempotencyKey: string) {
    return this.send<Order>('POST', `/payment-orders/${orderId}/cancel`, { idempotencyKey });
  }
  verifyTransactionPin(orderId: string, pin: string) {
    return this.send<TransactionProof>('POST', '/security/pin/verify-transaction', {
      body: { order_id: orderId, pin },
    });
  }
  authorize(
    orderId: string,
    proof: {
      quote_hash: string;
      challenge_id: string;
      pin_verification_token: string;
      device_assertion: AuthenticationJSON;
    },
    idempotencyKey: string,
  ) {
    return this.send<Order>('POST', `/payment-orders/${orderId}/authorizations`, {
      idempotencyKey,
      body: proof,
    });
  }
}

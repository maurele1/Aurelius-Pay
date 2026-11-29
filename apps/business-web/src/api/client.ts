import type { components } from '@aurelius/contracts/api';
import { AppError } from './errors';

type Schemas = components['schemas'];
export type Organization = Schemas['Organization'];
export type MerchantLocation = Schemas['MerchantLocation'];
export type MerchantTill = Schemas['MerchantTill'];
export type Membership = Schemas['Membership'];
export type OrgRole = Schemas['OrgRole'];
export type Balance = Schemas['Balance'];
export type BusinessInvoice = Schemas['BusinessInvoice'];
export type PaymentRequest = Schemas['PaymentRequest'];
export type Collection = Schemas['Collection'];
export type RefundQuote = Schemas['RefundQuote'];
export type RefundOrder = Schemas['RefundOrder'];
type SessionTokens = Schemas['SessionTokens'];

/** WebAuthn JSON as produced and consumed by @simplewebauthn/browser. */
export type PasskeyOptions = Record<string, unknown>;
export type PasskeyResponse = Record<string, unknown>;

interface Options {
  body?: unknown;
  auth?: 'session' | 'none' | { bearer: string };
  idempotencyKey?: string;
}

/**
 * The API seen from the Business portal. Tokens live in memory only: nothing is written to
 * localStorage or cookies, so a page reload asks for the passkey again. Every amount stays a string.
 */
export class Api {
  private access: string | null = null;
  private refreshToken: string | null = null;
  private refreshing: Promise<boolean> | null = null;
  private onSignedOut: (() => void) | null = null;

  constructor(
    private readonly base: string,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  get signedIn(): boolean {
    return this.access !== null;
  }

  /** Called when the session ends (refresh refused); the portal goes back to sign-in. */
  onSessionEnd(cb: () => void) {
    this.onSignedOut = cb;
  }

  private keep(tokens: SessionTokens) {
    this.access = tokens.access_token;
    this.refreshToken = tokens.refresh_token;
  }

  async send<T>(method: string, path: string, opts: Options = {}, retried = false): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
    const auth = opts.auth ?? 'session';
    if (auth === 'session' && this.access) headers['Authorization'] = `Bearer ${this.access}`;
    if (typeof auth === 'object') headers['Authorization'] = `Bearer ${auth.bearer}`;

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}/v1${path}`, {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
    } catch {
      throw AppError.offline();
    }
    if (res.status === 204) return undefined as T;
    const body = (await res.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    if (res.ok) return body as T;
    const code = body.error?.code ?? 'INTERNAL_ERROR';
    if (code === 'AUTHENTICATION_REQUIRED' && auth === 'session' && !retried) {
      if (await this.refresh()) return this.send<T>(method, path, opts, true);
    }
    throw new AppError(code, res.status, body.error?.message ?? code, body.error?.details ?? {});
  }

  private refresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      const token = this.refreshToken;
      if (!token) return false;
      try {
        this.keep(
          await this.send<SessionTokens>('POST', '/auth/refresh', {
            auth: 'none',
            body: { refresh_token: token },
          }),
        );
        return true;
      } catch {
        this.clear();
        return false;
      }
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  clear() {
    const had = this.access !== null;
    this.access = null;
    this.refreshToken = null;
    if (had) this.onSignedOut?.();
  }

  // ---- sign-in ----
  loginOptions() {
    return this.send<{ challenge_id: string; options: PasskeyOptions }>(
      'POST',
      '/auth/passkeys/login-options',
      { auth: 'none' },
    );
  }
  async login(challengeId: string, credential: PasskeyResponse) {
    this.keep(
      await this.send<SessionTokens>('POST', '/auth/passkeys/login', {
        auth: 'none',
        body: { challenge_id: challengeId, credential },
      }),
    );
  }
  redeemLink(code: string) {
    return this.send<{ link_token: string; expires_at: string }>(
      'POST',
      '/auth/device-links/redeem',
      { auth: 'none', body: { code } },
    );
  }
  registrationOptions(linkToken: string) {
    return this.send<{ challenge_id: string; options: PasskeyOptions }>(
      'POST',
      '/auth/passkeys/registration-options',
      { auth: { bearer: linkToken } },
    );
  }
  async registerLinkedPasskey(linkToken: string, challengeId: string, credential: PasskeyResponse) {
    const out = await this.send<{ credential_id: string; session?: SessionTokens }>(
      'POST',
      '/auth/passkeys/register',
      {
        auth: { bearer: linkToken },
        body: { challenge_id: challengeId, credential, device_name: 'Business portal' },
      },
    );
    if (!out.session) throw new AppError('AUTHENTICATION_REQUIRED', 401, 'No session');
    this.keep(out.session);
  }
  async logout() {
    try {
      await this.send<void>('POST', '/auth/logout');
    } finally {
      this.clear();
    }
  }

  // ---- organizations ----
  organizations() {
    return this.send<{ organizations: Organization[] }>('GET', '/organizations');
  }
  createOrganization(input: Record<string, string>, idempotencyKey: string) {
    return this.send<Organization>('POST', '/organizations', { body: input, idempotencyKey });
  }
  organization(id: string) {
    return this.send<Organization>('GET', `/organizations/${id}`);
  }
  balance(id: string) {
    return this.send<Balance>('GET', `/organizations/${id}/balance`);
  }
  locations(id: string) {
    return this.send<{ locations: MerchantLocation[] }>('GET', `/organizations/${id}/locations`);
  }
  createLocation(
    id: string,
    input: { name: string; address: string; city: string; services: string[] },
  ) {
    return this.send<MerchantLocation>('POST', `/organizations/${id}/locations`, { body: input });
  }
  tills(id: string, locationId: string) {
    return this.send<{ tills: MerchantTill[] }>(
      'GET',
      `/organizations/${id}/locations/${locationId}/tills`,
    );
  }
  createTill(id: string, locationId: string, label: string) {
    return this.send<MerchantTill>('POST', `/organizations/${id}/locations/${locationId}/tills`, {
      body: { label },
    });
  }
  members(id: string) {
    return this.send<{ members: Membership[] }>('GET', `/organizations/${id}/memberships`);
  }
  grant(id: string, input: { account_number: string; role: OrgRole; location_id?: string }) {
    return this.send<{ membership_id: string }>('POST', `/organizations/${id}/memberships`, {
      body: input,
    });
  }
  // ---- till (spec ch. 8, 9) ----
  /** Payment requests still waiting for money (or every status), scoped by the server to the role. */
  invoices(id: string, q: { location_id?: string; status?: BusinessInvoice['status'] } = {}) {
    return this.send<{ invoices: BusinessInvoice[] }>(
      'GET',
      `/organizations/${id}/invoices${query(q)}`,
    );
  }
  /** Money received and settled, with the biller's own confirmation shown separately. */
  collections(id: string, q: { location_id?: string } = {}) {
    return this.send<{ collections: Collection[] }>(
      'GET',
      `/organizations/${id}/collections${query(q)}`,
    );
  }
  createPaymentRequest(
    input: {
      organization_id: string;
      location_id: string;
      till_id?: string;
      amount_minor: string;
      currency: string;
      label: string;
      allow_partial: boolean;
    },
    idempotencyKey: string,
  ) {
    return this.send<PaymentRequest>('POST', '/invoices', { body: input, idempotencyKey });
  }
  // ---- refunds (spec ch. 8, 18) ----
  refundQuote(orderId: string, input: { amount_minor: string; reason: string }, key: string) {
    return this.send<RefundQuote>('POST', `/payment-orders/${orderId}/refund-quotes`, {
      body: input,
      idempotencyKey: key,
    });
  }
  refundOrder(refundQuoteId: string, key: string) {
    return this.send<RefundOrder>('POST', '/refund-orders', {
      body: { refund_quote_id: refundQuoteId },
      idempotencyKey: key,
    });
  }
  refunds(id: string, q: { status?: RefundOrder['status']; original_order_id?: string } = {}) {
    return this.send<{ refunds: RefundOrder[] }>(
      'GET',
      `/organizations/${id}/refund-orders${query(q)}`,
    );
  }
  /** The approver's PIN: sent once over TLS for this refund, never kept by the portal. */
  verifyRefundPin(refundId: string, pin: string) {
    return this.send<{
      quote_hash: string;
      challenge_id: string;
      pin_verification_token: string;
      options: PasskeyOptions;
    }>('POST', `/refund-orders/${refundId}/pin-verifications`, { body: { pin } });
  }
  authorizeRefund(
    refundId: string,
    body: {
      quote_hash: string;
      challenge_id: string;
      pin_verification_token: string;
      device_assertion: PasskeyResponse;
    },
    key: string,
  ) {
    return this.send<RefundOrder>('POST', `/refund-orders/${refundId}/authorizations`, {
      body,
      idempotencyKey: key,
    });
  }
  revoke(id: string, membershipId: string, reason: string) {
    return this.send<void>('DELETE', `/organizations/${id}/memberships/${membershipId}`, {
      body: { reason },
    });
  }
}

function query(q: Record<string, string | undefined>): string {
  const entries = Object.entries(q).filter((e): e is [string, string] => e[1] !== undefined);
  return entries.length ? `?${new URLSearchParams(entries).toString()}` : '';
}

/** A fresh random key per creation intent (spec ch. 14), reused only when retrying that intent. */
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

/** Integer minor units as text, grouped, never through a float. XAF has no decimals. */
export function formatMinor(minor: string, currency: string, lang: 'fr' | 'en'): string {
  const grouped = new Intl.NumberFormat(lang === 'fr' ? 'fr-FR' : 'en-GB').format(BigInt(minor));
  return `${grouped} ${currency === 'XAF' ? 'FCFA' : currency}`;
}

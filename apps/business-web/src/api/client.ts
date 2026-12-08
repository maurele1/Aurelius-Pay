import type { components } from '@aurelius/contracts/api';
import { AppError } from './errors';

type Schemas = components['schemas'];
export type Organization = Schemas['Organization'];
export type MerchantLocation = Schemas['MerchantLocation'];
export type OpenCountry = Schemas['OpenCountry'];
export type MerchantTill = Schemas['MerchantTill'];
export type Membership = Schemas['Membership'];
export type OrgRole = Schemas['OrgRole'];
export type Balance = Schemas['Balance'];
export type BusinessInvoice = Schemas['BusinessInvoice'];
export type PaymentRequest = Schemas['PaymentRequest'];
export type Collection = Schemas['Collection'];
export type RefundQuote = Schemas['RefundQuote'];
export type RefundOrder = Schemas['RefundOrder'];
export type FundingRequest = Schemas['FundingRequest'];
export type PayrollBatch = Schemas['PayrollBatch'];
export type PayrollVersion = NonNullable<PayrollBatch['version']>;
export type PayrollItem = Schemas['PayrollItem'];
type SessionTokens = Schemas['SessionTokens'];

/** WebAuthn JSON as produced and consumed by @simplewebauthn/browser. */
export type PasskeyOptions = Record<string, unknown>;
export type PasskeyResponse = Record<string, unknown>;

interface Options {
  body?: unknown;
  /** A non-JSON body, such as a payroll file (text/csv), sent as is. */
  text?: { type: string; content: string };
  /** Read the answer as text (a CSV download) instead of JSON. */
  asText?: boolean;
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
    const headers: Record<string, string> = {
      Accept: opts.asText ? 'text/csv' : 'application/json',
    };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.text) headers['Content-Type'] = opts.text.type;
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
        ...(opts.text ? { body: opts.text.content } : {}),
      });
    } catch {
      throw AppError.offline();
    }
    if (res.status === 204) return undefined as T;
    if (res.ok && opts.asText) return (await res.text()) as T;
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
  /** Countries where an organization can be opened, with their currency (ADR-0026). */
  countries() {
    return this.send<{ countries: OpenCountry[] }>('GET', '/countries', { auth: 'none' });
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
  // ---- payroll (spec ch. 8, 18; ADR-0011) ----
  /** Asks for a SIMULATED bank transfer; nothing is credited until the bank confirms it. */
  requestFunding(id: string, amountMinor: string, key: string) {
    return this.send<FundingRequest>('POST', `/organizations/${id}/funding-requests`, {
      body: { amount_minor: amountMinor },
      idempotencyKey: key,
    });
  }
  fundingRequests(id: string) {
    return this.send<{ funding_requests: FundingRequest[] }>(
      'GET',
      `/organizations/${id}/funding-requests`,
    );
  }
  payrollBatches(id: string) {
    return this.send<{ payroll_batches: PayrollBatch[] }>(
      'GET',
      `/organizations/${id}/payroll-batches`,
    );
  }
  createPayrollBatch(
    input: { organization_id: string; period: string; label?: string },
    key: string,
  ) {
    return this.send<PayrollBatch>('POST', '/payroll-batches', {
      body: input,
      idempotencyKey: key,
    });
  }
  payrollBatch(batchId: string) {
    return this.send<PayrollBatch>('GET', `/payroll-batches/${batchId}`);
  }
  /** The file goes as text/csv, read by the server as data only; it becomes the next version. */
  uploadPayroll(batchId: string, csv: string, key: string) {
    return this.send<PayrollBatch>('POST', `/payroll-batches/${batchId}/versions`, {
      text: { type: 'text/csv', content: csv },
      idempotencyKey: key,
    });
  }
  validatePayroll(batchId: string) {
    return this.send<PayrollBatch>('POST', `/payroll-batches/${batchId}/validate`);
  }
  /** Approves exactly the version that was shown: its number and its content hash. */
  approvePayroll(batchId: string, version: { version_no: number; content_hash: string }) {
    return this.send<PayrollBatch>('POST', `/payroll-batches/${batchId}/approve`, {
      body: version,
    });
  }
  payrollItems(batchId: string) {
    return this.send<{ version_no: number | null; items: PayrollItem[] }>(
      'GET',
      `/payroll-batches/${batchId}/items`,
    );
  }
  payrollExport(batchId: string) {
    return this.send<string>('GET', `/payroll-batches/${batchId}/export`, { asText: true });
  }
  payrollTemplate() {
    return this.send<string>('GET', '/payroll-template', { asText: true });
  }
  /** The approver's PIN for this line only: sent once over TLS, never kept by the portal. */
  verifyPayrollPin(itemId: string, pin: string) {
    return this.send<{
      item_hash: string;
      challenge_id: string;
      pin_verification_token: string;
      options: PasskeyOptions;
    }>('POST', `/payroll-items/${itemId}/pin-verifications`, { body: { pin } });
  }
  authorizePayrollItem(
    itemId: string,
    body: {
      item_hash: string;
      challenge_id: string;
      pin_verification_token: string;
      device_assertion: PasskeyResponse;
    },
    key: string,
  ) {
    return this.send<PayrollItem>('POST', `/payroll-items/${itemId}/authorizations`, {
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

/**
 * Decimals of a currency from the platform's ISO 4217 data (ADR-0026: no currency list written in
 * the portal). Null for a code the platform does not know: the amount is then shown in minor units.
 */
function currencyDecimals(currency: string): number | null {
  try {
    return (
      new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
        .maximumFractionDigits ?? null
    );
  } catch {
    return null;
  }
}

/** Integer minor units as text, grouped, never through a float (XAF has no decimals). */
export function formatMinor(minor: string, currency: string, lang: 'fr' | 'en'): string {
  const negative = minor.startsWith('-');
  const digits = BigInt(negative ? minor.slice(1) : minor).toString();
  const d = currencyDecimals(currency);
  const locale = lang === 'fr' ? 'fr-FR' : 'en-GB';
  if (d === null) return `${minor} ${currency} (minor)`;
  const whole = d === 0 ? digits : digits.padStart(d + 1, '0').slice(0, -d);
  const frac = d === 0 ? '' : digits.padStart(d + 1, '0').slice(-d);
  const grouped = new Intl.NumberFormat(locale).format(BigInt(whole));
  const symbol = currency === 'XAF' || currency === 'XOF' ? 'FCFA' : currency;
  return `${negative ? '-' : ''}${grouped}${frac ? (lang === 'fr' ? ',' : '.') + frac : ''} ${symbol}`;
}

/**
 * What a person typed → minor units as a string, or null if it is not a positive amount in this
 * currency (its ISO decimals at most; XAF none). Never through a float.
 */
export function parseAmount(text: string, currency: string): string | null {
  const clean = text.replace(/[\s\u202f\u00a0]/g, '');
  const d = currencyDecimals(currency);
  if (d === null) return null;
  const re = d === 0 ? /^\d{1,15}$/ : new RegExp(`^\\d{1,15}([.,]\\d{1,${d}})?$`);
  if (!re.test(clean)) return null;
  const [whole, frac = ''] = clean.split(/[.,]/);
  const minor = BigInt(whole! + frac.padEnd(d, '0'));
  return minor > 0n ? minor.toString() : null;
}

/** The country's name in the reader's language, from the browser (no list in the portal). */
export function countryName(code: string, lang: 'fr' | 'en'): string {
  try {
    return new Intl.DisplayNames([lang], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

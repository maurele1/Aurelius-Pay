import type { components } from '@aurelius/contracts/api';
import { AppError } from './errors';

type Schemas = components['schemas'];
export type StaffRole = Schemas['StaffRole'];
export type StaffMe = Schemas['StaffMe'];
export type StaffMember = Schemas['StaffMember'];
export type OpsRequest = Schemas['OpsRequest'] & {
  enrollment_code?: string;
  enrollment_code_expires_at?: string;
};
export type OpsRequestStatus = OpsRequest['status'];
type SessionTokens = Schemas['SessionTokens'];
export type CaseType = Schemas['CaseType'];
export type QueueItem = Schemas['QueueItem'];
export type OpsCase = Schemas['OpsCase'];
export type FeeRuleInput = Schemas['FeeRuleInput'];
export type TaxRuleInput = Schemas['TaxRuleInput'];
export type PricingRule = Schemas['PricingRule'] & Record<string, unknown>;
export type RevenueReport = {
  from: string;
  to: string;
  currencies: Schemas['RevenueByCurrency'][];
  simulation: boolean;
};
export interface CheckRun {
  run_id: string;
  business_date: string;
  status: 'PASSED' | 'FAILED';
  findings: number;
  started_at: string;
  finished_at: string;
}
export interface AuditEvent {
  id: string;
  at: string;
  actor: { user_id: string; staff_name: string | null } | null;
  action: string;
  object_type: string;
  object_id: string | null;
  correlation_id: string | null;
  details: Record<string, unknown>;
}
export interface AccessEntry {
  id: string;
  at: string;
  staff: { staff_user_id: string; display_name: string };
  subject_user_id: string;
  case_type: string;
  case_id: string;
  purpose: string;
}
export type AuditFilters = Record<string, string>;
export type CaseDecision =
  | 'CAPTURE'
  | 'RELEASE'
  | 'APPROVE'
  | 'REJECT'
  | 'TAKE'
  | 'NOTE'
  | 'CLOSE_NO_CREDIT'
  | 'LIFT_RESTRICTION'
  | 'REPLY'
  | 'CLOSE'
  | 'ANSWER';

/** The URL slug of each queue (the API's path parameter). */
export const CASE_SLUGS: Record<CaseType, string> = {
  RISK_REVIEW: 'risk-review',
  RECOVERY: 'recovery',
  KYC: 'kyc',
  KYB: 'kyb',
  DISPUTE: 'dispute',
  RECONCILIATION: 'reconciliation',
  CLOSURE: 'closure',
  DATA_RIGHTS: 'data-rights',
  SUPPORT: 'support',
};
export const caseTypeOf = (slug: string): CaseType | null =>
  (Object.keys(CASE_SLUGS) as CaseType[]).find((t) => CASE_SLUGS[t] === slug) ?? null;

export type NewOpsRequest =
  | {
      kind: 'STAFF_ENROLLMENT';
      reason: string;
      display_name: string;
      roles: StaffRole[];
      language: 'fr' | 'en';
      customer_account_number?: string;
    }
  | { kind: 'ROLE_GRANT' | 'ROLE_REVOKE'; reason: string; staff_user_id: string; role: StaffRole }
  | { kind: 'STAFF_SUSPEND'; reason: string; staff_user_id: string }
  | { kind: 'RECOVERY_APPROVAL'; reason: string; recovery_case_id: string }
  | { kind: 'DISPUTE_CREDIT'; reason: string; dispute_id: string; amount_minor: string }
  | { kind: 'FEE_RULE_CHANGE'; reason: string; action: 'NEW_VERSION'; rule: FeeRuleInput }
  | { kind: 'TAX_RULE_CHANGE'; reason: string; action: 'NEW_VERSION'; rule: TaxRuleInput }
  | {
      kind: 'FEE_RULE_CHANGE' | 'TAX_RULE_CHANGE';
      reason: string;
      action: 'END';
      rule_id: string;
      ends_at: string;
    }
  | {
      kind: 'ADJUSTMENT';
      reason: string;
      reconciliation_item_id: string;
      account_number: string;
      direction: 'CREDIT' | 'DEBIT';
      counterpart: 'SUSPENSE' | 'LOSSES_AND_RETURNS';
      amount_minor: string;
    }
  | { kind: 'RECONCILIATION_CLOSE'; reason: string; reconciliation_item_id: string }
  | { kind: 'CIRCUIT_REOPEN'; reason: string; circuit: Circuit }
  | { kind: 'COUNTRY_CHANGE'; reason: string; country: CountrySettings }
  | { kind: 'FUNDING_METHOD_CHANGE'; reason: string; funding_method: FundingMethodSettings };

/** A country and its partner bank, link domain and hosting (ADR-0027). */
export type CountrySettings = Schemas['CountrySettings'];
export type CountryRow = CountrySettings & {
  updated_at: string;
  pending_request_id: string | null;
};

/** A funding method of a country: its connector and whether it is open (ADR-0028). */
export type FundingMethod = Schemas['FundingMethod'];
export type FundingMethodSettings = Schemas['FundingMethodSettings'];
export type FundingMethodRow = FundingMethodSettings & {
  simulation: boolean;
  updated_at: string;
  pending_request_id: string | null;
};

/** Emergency stop per circuit (ADR-0024). */
export type Circuit = Schemas['Circuit'];
export type CircuitState = Schemas['CircuitState'];
export type OpsDashboard = Schemas['OpsDashboard'];
export interface CircuitEvent {
  action: 'STOP' | 'REOPEN';
  reason: string;
  by: { staff_user_id: string; display_name: string };
  request_id: string | null;
  at: string;
}

/** WebAuthn JSON as produced and consumed by @simplewebauthn/browser. */
export type PasskeyOptions = Record<string, unknown>;
export type PasskeyResponse = Record<string, unknown>;

interface Options {
  body?: unknown;
  /** The answer is a file (CSV), returned as text. */
  text?: boolean;
  auth?: 'session' | 'none' | { bearer: string };
}

/**
 * The API seen from the operations portal (ADR-0013). Tokens live in memory only: nothing is written to
 * localStorage or cookies, so a page reload asks for the passkey again. An operations session ends after 15 minutes idle and 8 hours in all.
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
    if (opts.text && res.ok) return (await res.text()) as T;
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
        body: { challenge_id: challengeId, credential, device_name: 'Operations portal' },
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

  // ---- operations ----
  me() {
    return this.send<StaffMe>('GET', '/ops/me');
  }
  staff() {
    return this.send<{ staff: StaffMember[] }>('GET', '/ops/staff');
  }
  requests(status?: OpsRequestStatus) {
    return this.send<{ requests: OpsRequest[] }>(
      'GET',
      `/ops/requests${status ? `?status=${status}` : ''}`,
    );
  }
  createRequest(input: NewOpsRequest) {
    return this.send<OpsRequest>('POST', '/ops/requests', { body: input });
  }
  decide(id: string, decision: 'APPROVE' | 'REJECT', note?: string) {
    return this.send<OpsRequest>('POST', `/ops/requests/${id}/decisions`, {
      body: note ? { decision, note } : { decision },
    });
  }
  cancel(id: string) {
    return this.send<OpsRequest>('POST', `/ops/requests/${id}/cancel`);
  }

  // ---- emergency stop per circuit (ADR-0024) ----
  circuits() {
    return this.send<{
      circuits: CircuitState[];
      can_stop: boolean;
      can_request_reopen: boolean;
      simulation: boolean;
    }>('GET', '/ops/circuits');
  }
  circuitEvents(circuit: Circuit) {
    return this.send<{ circuit: Circuit; events: CircuitEvent[] }>(
      'GET',
      `/ops/circuits/${circuit}/events`,
    );
  }
  stopCircuit(circuit: Circuit, reason: string) {
    return this.send<CircuitState>('POST', `/ops/circuits/${circuit}/stop`, { body: { reason } });
  }

  dashboard(from: string, to: string) {
    return this.send<OpsDashboard>(
      'GET',
      `/ops/dashboard?${new URLSearchParams({ from, to }).toString()}`,
    );
  }

  // ---- finance and audit (ADR-0015) ----
  pricingRules() {
    return this.send<{ fee_rules: PricingRule[]; tax_rules: PricingRule[]; simulation: boolean }>(
      'GET',
      '/ops/pricing/rules',
    );
  }
  revenue(from: string, to: string) {
    return this.send<RevenueReport>(
      'GET',
      `/ops/finance/revenue?${new URLSearchParams({ from, to }).toString()}`,
    );
  }
  /** Configured countries and their currencies (ADR-0026). */
  opsCountries() {
    return this.send<{
      countries: CountryRow[];
      currencies: string[];
      bank_connectors: string[];
      can_prepare: boolean;
      simulation: boolean;
    }>('GET', '/ops/countries');
  }
  /** Funding methods per country (ADR-0028). */
  opsFundingMethods() {
    return this.send<{
      funding_methods: FundingMethodRow[];
      methods: FundingMethod[];
      connectors: string[];
      can_prepare: boolean;
      simulation: boolean;
    }>('GET', '/ops/funding-methods');
  }
  countries() {
    return this.send<{ countries: Schemas['OpenCountry'][] }>('GET', '/countries', {
      auth: 'none',
    });
  }
  ledgerChecks() {
    return this.send<{ runs: CheckRun[] }>('GET', '/ops/ledger-checks');
  }
  reportMismatch(input: { currency: string; difference_minor: string; description: string }) {
    return this.send<{ reconciliation_item_id: string; reference: string }>(
      'POST',
      '/ops/reconciliation-items',
      { body: input },
    );
  }
  auditEvents(filters: AuditFilters) {
    return this.send<{ events: AuditEvent[]; next_before: string | null }>(
      'GET',
      `/ops/audit/events${query(filters)}`,
    );
  }
  auditAccess(filters: AuditFilters) {
    return this.send<{ entries: AccessEntry[]; next_before: string | null }>(
      'GET',
      `/ops/audit/access${query(filters)}`,
    );
  }
  /** The CSV text of an export (at most 10 000 rows), with the same filters. */
  auditExport(log: 'events' | 'access', filters: AuditFilters) {
    return this.send<string>('GET', `/ops/audit/${log}/export${query(filters)}`, { text: true });
  }

  // ---- work queues (ADR-0014) ----
  queue(type: CaseType) {
    return this.send<{ case_type: CaseType; items: QueueItem[] }>(
      'GET',
      `/ops/queues/${CASE_SLUGS[type]}`,
    );
  }
  /** By case reference (DS-…) or account number only, never by name. */
  search(q: string) {
    return this.send<{ items: QueueItem[] }>('GET', `/ops/search?q=${encodeURIComponent(q)}`);
  }
  openCase(type: CaseType, id: string) {
    return this.send<OpsCase>('GET', `/ops/cases/${CASE_SLUGS[type]}/${id}`);
  }
  decideCase(type: CaseType, id: string, decision: CaseDecision, note: string) {
    return this.send<OpsCase>('POST', `/ops/cases/${CASE_SLUGS[type]}/${id}/decisions`, {
      body: { decision, note },
    });
  }
}

/** A query string from the filters that are set. */
function query(filters: AuditFilters): string {
  const set = Object.entries(filters).filter(([, v]) => v !== '');
  return set.length ? `?${new URLSearchParams(set).toString()}` : '';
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

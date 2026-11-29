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
export type CaseDecision =
  'CAPTURE' | 'RELEASE' | 'APPROVE' | 'REJECT' | 'TAKE' | 'NOTE' | 'CLOSE_NO_CREDIT';

/** The URL slug of each queue (the API's path parameter). */
export const CASE_SLUGS: Record<CaseType, string> = {
  RISK_REVIEW: 'risk-review',
  RECOVERY: 'recovery',
  KYC: 'kyc',
  KYB: 'kyb',
  DISPUTE: 'dispute',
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
  | { kind: 'DISPUTE_CREDIT'; reason: string; dispute_id: string; amount_minor: string };

/** WebAuthn JSON as produced and consumed by @simplewebauthn/browser. */
export type PasskeyOptions = Record<string, unknown>;
export type PasskeyResponse = Record<string, unknown>;

interface Options {
  body?: unknown;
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

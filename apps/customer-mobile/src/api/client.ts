import type { components } from '@aurelius/contracts/api';
import { ApiClient } from '@aurelius/ui/src/api/client-base';
import type { AuthenticationJSON, RequestOptionsJSON } from '@aurelius/security/src/passkey';
import type { OpenCountry } from '@aurelius/ui/src/countries';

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
export type ApCard = Schemas['ApCard'];
export type ApReceiveAccount = Schemas['ApReceiveAccount'];
export type PaymentRequest = Schemas['ApPaymentRequest'];
export type ProximitySession = Schemas['ProximitySession'];
export type OpenedProximitySession = ProximitySession & {
  reference: string;
  qr_payload: string | null;
};
export type Biller = Schemas['Biller'];
export type InvoiceLookup = Schemas['InvoiceLookup'];
export type PublicInvoice = Schemas['PublicInvoice'];
export type AgentPoint = Schemas['AgentPoint'];
export type WithdrawalQuote = Schemas['CashWithdrawalQuote'];
export type WalletTopup = Schemas['WalletTopup'];
export type InboundTransfer = Schemas['InboundTransfer'];
export type TopupMethod = WalletTopup['method'];
export type OpenFundingMethod = {
  method: Schemas['FundingMethod'];
  provider_name: string | null;
  simulation: boolean;
};
export type Withdrawal = Schemas['CashWithdrawal'];
export type Dispute = Schemas['Dispute'];
export type SupportCase = Schemas['SupportCase'];
export type SupportSubjectKind = Schemas['SupportCaseSummary']['subject_kind'];
export type SupportTopic = Schemas['SupportCaseSummary']['topic'];
export type PaymentDisputeCategory = Extract<
  Schemas['DisputeCategory'],
  | 'DUPLICATE_PAYMENT'
  | 'WRONG_BENEFICIARY'
  | 'BILL_NOT_RECONCILED'
  | 'UNEXPECTED_FEES'
  | 'SERVICE_NOT_PROVIDED'
  | 'ACCOUNT_COMPROMISED'
>;
export type ClosureRequest = Schemas['ClosureRequest'];
export type ClosureBlocker = Schemas['ClosureBlocker'];
export type DataRightsRequest = Schemas['DataRightsRequest'];
export interface ClosureState {
  account_id: string;
  account_status: string;
  request: ClosureRequest | null;
  blockers: ClosureBlocker[];
}
export type Group = Schemas['Group'];
export type GroupRules = Schemas['GroupRules'];
export type GroupRound = Schemas['GroupSchedules']['rounds'][number];
export type ContributionQuote = Schemas['ContributionQuote'];
export type DistributionProposal = Schemas['DistributionProposal'];

/** What a responsible proposes; the server checks every member is in the order once. */
export interface RulesProposal {
  contribution_minor: string;
  frequency: 'WEEKLY' | 'MONTHLY';
  start_date: string;
  exit_terms: string;
  payout_order: string[];
}

/** The proofs of one withdrawal: the customer's PIN token and this phone's passkey signature. */
export interface WithdrawalRequest {
  cash_withdrawal_quote_id: string;
  quote_hash: string;
  challenge_id: string;
  pin_verification_token: string;
  device_assertion: AuthenticationJSON;
}

/** The reserved withdrawal; the code comes once, in this answer only (never on a replay). */
export type ReservedWithdrawal = Withdrawal & {
  withdrawal_code: string | null;
  qr_payload: string | null;
};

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

/** The customer app's routes; the session and the passkey login live in ApiClient. */
export class Api extends ApiClient {
  // ---- signup (spec ch. 5, 6) ----
  /** Countries where an account can be opened (configuration on the server, ADR-0026). */
  countries() {
    return this.send<{ countries: OpenCountry[] }>('GET', '/countries', { auth: 'none' });
  }
  createRegistration(language: 'fr' | 'en', country: string, termsVersion: string) {
    return this.send<{ registration_id: string; registration_token: string }>(
      'POST',
      '/registrations',
      {
        auth: 'none',
        body: { language, country, terms_version: termsVersion },
      },
    );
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
  /** One-time code for the Business portal or the agent app; needs a recent passkey check. */
  createDeviceLink(audience: 'BUSINESS' | 'AGENT' = 'BUSINESS') {
    return this.send<{
      device_link_id: string;
      code: string;
      audience: 'BUSINESS' | 'AGENT';
      expires_at: string;
    }>('POST', '/auth/device-links', { body: { audience } });
  }
  revokeDevice(id: string) {
    return this.send<void>('DELETE', `/devices/${id}`);
  }

  // ---- closure and data rights (ADR-0016) ----
  closure(accountId: string) {
    return this.send<ClosureState>('GET', `/accounts/${accountId}/closure`);
  }
  /** Needs the PIN and a recent passkey check; the account must be empty. */
  requestClosure(accountId: string, pin: string) {
    return this.send<ClosureRequest>('POST', `/accounts/${accountId}/closure`, { body: { pin } });
  }
  cancelClosure(accountId: string) {
    return this.send<ClosureRequest>('POST', `/accounts/${accountId}/closure/cancel`);
  }
  /** Everything held about the customer, as JSON; needs a recent passkey check. */
  exportData() {
    return this.send<Record<string, unknown>>('GET', '/privacy/export');
  }
  dataRequests() {
    return this.send<{ requests: DataRightsRequest[] }>('GET', '/privacy/requests');
  }
  createDataRequest(kind: 'RECTIFICATION' | 'ERASURE', details: string) {
    return this.send<DataRightsRequest>('POST', '/privacy/requests', { body: { kind, details } });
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

  // ---- AP card (ADR-0018) ----
  apCard() {
    return this.send<ApCard>('GET', '/ap-card');
  }

  // ---- payment requests (ADR-0019): none of these moves money ----
  createPaymentRequest(
    input: {
      payerAccountNumber: string;
      payeeAccountId: string;
      amountMinor: string;
      currency: string;
      reason?: string;
    },
    idempotencyKey: string,
  ) {
    return this.send<PaymentRequest>('POST', '/payment-requests', {
      idempotencyKey,
      body: {
        payer_account_number: input.payerAccountNumber,
        payee_account_id: input.payeeAccountId,
        amount_minor: input.amountMinor,
        currency: input.currency,
        ...(input.reason ? { reason: input.reason } : {}),
      },
    });
  }
  paymentRequests(box: 'incoming' | 'outgoing') {
    return this.send<{ requests: PaymentRequest[] }>('GET', `/payment-requests?box=${box}`);
  }
  paymentRequest(id: string) {
    return this.send<PaymentRequest>('GET', `/payment-requests/${id}`);
  }
  declinePaymentRequest(id: string, opts: { block: boolean; report: boolean }) {
    return this.send<PaymentRequest>('POST', `/payment-requests/${id}/decline`, { body: opts });
  }
  cancelPaymentRequest(id: string) {
    return this.send<PaymentRequest>('POST', `/payment-requests/${id}/cancel`);
  }
  /** Opens a request addressed to me: names who asks and fixes the amount. No debit. */
  lookupRequest(id: string) {
    return this.send<Lookup>('POST', '/beneficiary-lookups', {
      body: { payment_request_id: id },
    });
  }

  // ---- proximity sessions (ADR-0020): none of these moves money ----
  openProximity(accountId?: string, channel: 'QR' | 'BLE' = 'QR') {
    return this.send<OpenedProximitySession>('POST', '/proximity-sessions', {
      body: { channel, ...(accountId ? { account_id: accountId } : {}) },
    });
  }
  joinProximity(reference: string, accountId?: string) {
    return this.send<ProximitySession>('POST', '/proximity-sessions/join', {
      body: { reference, ...(accountId ? { account_id: accountId } : {}) },
    });
  }
  proximitySession(id: string) {
    return this.send<ProximitySession>('GET', `/proximity-sessions/${id}`);
  }
  chooseProximityRole(id: string, role: 'PAY' | 'RECEIVE', amountMinor?: string) {
    return this.send<ProximitySession>('POST', `/proximity-sessions/${id}/role`, {
      body: { role, ...(amountMinor ? { amount_minor: amountMinor } : {}) },
    });
  }
  cancelProximity(id: string) {
    return this.send<ProximitySession>('POST', `/proximity-sessions/${id}/cancel`);
  }
  lookupProximity(id: string) {
    return this.send<Lookup>('POST', '/beneficiary-lookups', {
      body: { proximity_session_id: id },
    });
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

  // ---- top-up by mobile money (ADR-0029) ----
  fundingMethods(country: string) {
    return this.send<{ country: string; funding_methods: OpenFundingMethod[] }>(
      'GET',
      '/funding-methods',
      { query: { country } },
    );
  }
  topupQuote(
    input: {
      accountId: string;
      method: TopupMethod;
      amountMinor: string;
      payerPhone: string | null;
    },
    idempotencyKey: string,
  ) {
    return this.send<WalletTopup>('POST', '/wallet-topups', {
      idempotencyKey,
      body: {
        payment_account_id: input.accountId,
        method: input.method,
        amount_minor: input.amountMinor,
        // A card has no paying number: the card is entered on the acquirer's page only.
        ...(input.payerPhone ? { payer_phone: input.payerPhone } : {}),
      },
    });
  }
  /**
   * Sends the request to the payer's phone (mobile money), or returns the card acquirer's page
   * (card). The customer approves there, never in this app.
   */
  startTopup(id: string, idempotencyKey: string) {
    return this.send<WalletTopup>('POST', `/wallet-topups/${id}/start`, { idempotencyKey });
  }
  topup(id: string) {
    return this.send<WalletTopup>('GET', `/wallet-topups/${id}`);
  }

  // ---- money received from abroad (ADR-0031) ----
  inboundTransfers() {
    return this.send<{ inbound_transfers: InboundTransfer[] }>('GET', '/inbound-transfers');
  }
  inboundTransfer(id: string) {
    return this.send<InboundTransfer>('GET', `/inbound-transfers/${id}`);
  }

  // ---- cash at an agent (spec ch. 11) ----
  agentPoints(city?: string) {
    return this.send<{ agent_points: AgentPoint[] }>('GET', '/agent-points', { query: { city } });
  }
  withdrawalQuote(
    input: { accountId: string; pointId: string; amountMinor: string },
    idempotencyKey: string,
  ) {
    return this.send<WithdrawalQuote>('POST', '/cash-withdrawal-quotes', {
      idempotencyKey,
      body: {
        account_id: input.accountId,
        agent_point_id: input.pointId,
        amount_minor: input.amountMinor,
      },
    });
  }
  /** The customer's own PIN, for this withdrawal only. */
  verifyWithdrawalPin(quoteId: string, pin: string) {
    return this.send<
      Omit<WithdrawalRequest, 'device_assertion'> & {
        expires_at: string;
        options: RequestOptionsJSON;
      }
    >('POST', `/cash-withdrawal-quotes/${quoteId}/pin-verifications`, { body: { pin } });
  }
  reserveWithdrawal(proof: WithdrawalRequest, idempotencyKey: string) {
    return this.send<ReservedWithdrawal>('POST', '/cash-operations', {
      idempotencyKey,
      body: { kind: 'WITHDRAWAL', ...proof },
    });
  }
  withdrawal(id: string) {
    return this.send<Withdrawal>('GET', `/cash-operations/${id}`);
  }
  cancelWithdrawal(id: string) {
    return this.send<Withdrawal>('POST', `/cash-operations/${id}/cancel`);
  }
  /** Cash not received: a case for operations; the funds stay reserved, no refund is promised. */
  reportCashNotReceived(operationId: string, description: string, idempotencyKey: string) {
    return this.send<Dispute>('POST', '/disputes', {
      idempotencyKey,
      body: { category: 'CASH_NOT_RECEIVED', cash_operation_id: operationId, description },
    });
  }

  /** A problem with a completed payment (ADR-0022): a case for support, no promised refund. */
  reportPaymentProblem(
    orderId: string,
    category: PaymentDisputeCategory,
    description: string,
    idempotencyKey: string,
  ) {
    return this.send<Dispute>('POST', '/disputes', {
      idempotencyKey,
      body: { category, payment_order_id: orderId, description },
    });
  }
  // ---- support cases (spec ch. 23, ADR-0023) ----
  openSupportCase(
    body: {
      subject_kind: SupportSubjectKind;
      subject_id?: string;
      topic: SupportTopic;
      message: string;
    },
    idempotencyKey: string,
  ) {
    return this.send<SupportCase>('POST', '/support-cases', { idempotencyKey, body });
  }
  supportCases() {
    return this.send<{ support_cases: Schemas['SupportCaseSummary'][] }>('GET', '/support-cases');
  }
  supportCase(id: string) {
    return this.send<SupportCase>('GET', `/support-cases/${id}`);
  }
  replySupportCase(id: string, message: string) {
    return this.send<SupportCase>('POST', `/support-cases/${id}/messages`, { body: { message } });
  }
  /** Someone else uses the account: debits stop and other sessions end at once. */
  reportAccountCompromised(description: string, idempotencyKey: string) {
    return this.send<Dispute>('POST', '/disputes', {
      idempotencyKey,
      body: { category: 'ACCOUNT_COMPROMISED', description },
    });
  }

  // ---- tontines, DIRECT mode (spec ch. 10, DEC-12) ----
  groups() {
    return this.send<{ groups: Group[] }>('GET', '/groups');
  }
  group(id: string) {
    return this.send<Group>('GET', `/groups/${id}`);
  }
  createGroup(name: string, currency: string, accountId: string) {
    return this.send<Group>('POST', '/groups', {
      body: { name, currency, payment_account_id: accountId },
    });
  }
  inviteToGroup(id: string, accountNumber: string, role: 'MEMBER' | 'RESPONSIBLE') {
    return this.send<Group>('POST', `/groups/${id}/invitations`, {
      body: { account_number: accountNumber, role },
    });
  }
  joinGroup(id: string, accountId: string) {
    return this.send<Group>('POST', `/groups/${id}/join`, {
      body: { payment_account_id: accountId },
    });
  }
  declineGroup(id: string) {
    return this.send<{ group_id: string; status: 'DECLINED' }>('POST', `/groups/${id}/decline`);
  }
  proposeRules(id: string, rules: RulesProposal) {
    return this.send<Group>('POST', `/groups/${id}/rule-versions`, { body: rules });
  }
  /** Accepts exactly the version shown: a newer one gives QUOTE_CHANGED. */
  acceptRules(id: string, versionNo: number, rulesHash: string) {
    return this.send<Group>('POST', `/groups/${id}/consents`, {
      body: { version_no: versionNo, rules_hash: rulesHash },
    });
  }
  groupSchedules(id: string) {
    return this.send<{ group_id: string; currency: string; rounds: GroupRound[] }>(
      'GET',
      `/groups/${id}/schedules`,
    );
  }
  /** A quote for the caller's own contribution; then the usual order, PIN and passkey. */
  contributionQuote(contributionId: string, idempotencyKey: string) {
    return this.send<ContributionQuote>('POST', '/contribution-quotes', {
      idempotencyKey,
      body: { contribution_id: contributionId },
    });
  }
  distributionProposals(groupId: string) {
    return this.send<{ proposals: DistributionProposal[] }>(
      'GET',
      `/groups/${groupId}/distribution-proposals`,
    );
  }
  proposeDistribution(groupId: string, roundA: number, roundB: number, reason: string) {
    return this.send<DistributionProposal>('POST', '/distribution-proposals', {
      body: { group_id: groupId, round_a: roundA, round_b: roundB, reason },
    });
  }
  answerDistribution(proposalId: string, decision: 'APPROVE' | 'REJECT') {
    return this.send<DistributionProposal>(
      'POST',
      `/distribution-proposals/${proposalId}/approvals`,
      { body: { decision } },
    );
  }
}

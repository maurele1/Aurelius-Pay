import type { components } from '@aurelius/contracts/api';
import { ApiClient } from '@aurelius/ui/src/api/client-base';
import type { AuthenticationJSON, RequestOptionsJSON } from '@aurelius/security/src/passkey';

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
export type AgentPoint = Schemas['AgentPoint'];
export type WithdrawalQuote = Schemas['CashWithdrawalQuote'];
export type Withdrawal = Schemas['CashWithdrawal'];
export type Dispute = Schemas['Dispute'];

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
}

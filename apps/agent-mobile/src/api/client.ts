import type { components } from '@aurelius/contracts/api';
import type { AuthenticationJSON, RequestOptionsJSON } from '@aurelius/security/src/passkey';
import { ApiClient } from '@aurelius/ui/src/api/client-base';

export type Schemas = components['schemas'];
export type Organization = Schemas['Organization'];
export type Location = Schemas['MerchantLocation'];
export type Point = Schemas['AgentPoint'];
export type Till = Schemas['AgentTill'];
export type TillCount = Schemas['TillCount'];
export type DepositQuote = Schemas['CashDepositQuote'];
export type Deposit = Schemas['CashOperation'];
export type Withdrawal = Schemas['CashWithdrawal'];
export type Dispute = Schemas['Dispute'];
export type CashOperation = Deposit | Withdrawal;

export interface DepositProof {
  cash_deposit_quote_id: string;
  quote_hash: string;
  challenge_id: string;
  pin_verification_token: string;
  expires_at: string;
  options: RequestOptionsJSON;
}

/** The proofs of one deposit: the operator's PIN token and this phone's passkey signature. */
export type DepositRequest = Omit<DepositProof, 'expires_at' | 'options'> & {
  device_assertion: AuthenticationJSON;
};

/**
 * The agent app's routes (spec ch. 18 "Agents"). Its session is an AGENT session: the API opens
 * the cash routes to it and refuses the customer's and the portal's routes.
 */
export class AgentApi extends ApiClient {
  // ---- linking this phone (ADR-0008) ----
  /** The one-time code from the customer app becomes a token that may register this phone only. */
  redeemLink(code: string) {
    return this.send<{ link_token: string; audience: 'AGENT' | 'BUSINESS'; expires_at: string }>(
      'POST',
      '/auth/device-links/redeem',
      { auth: 'none', body: { code } },
    );
  }

  // ---- agent points and tills ----
  organizations() {
    return this.send<{ organizations: Organization[] }>('GET', '/organizations');
  }
  locations(orgId: string) {
    return this.send<{ locations: Location[] }>('GET', `/organizations/${orgId}/locations`);
  }
  point(id: string) {
    return this.send<Point>('GET', `/agent-points/${id}`);
  }
  myTills(status?: 'OPEN' | 'CLOSED') {
    return this.send<{ tills: Till[] }>('GET', '/agent-tills', { query: { status } });
  }
  openTill(pointId: string, openingCountMinor: string) {
    return this.send<Till>('POST', '/agent-tills', {
      body: { agent_point_id: pointId, opening_count_minor: openingCountMinor },
    });
  }
  till(id: string) {
    return this.send<Till>('GET', `/agent-tills/${id}`);
  }
  countTill(id: string, kind: 'INTERIM' | 'CLOSING', countedMinor: string) {
    return this.send<TillCount>('POST', `/agent-tills/${id}/counts`, {
      body: { kind, counted_minor: countedMinor },
    });
  }

  // ---- deposits (spec ch. 11 "Dépôt d'espèces") ----
  depositQuote(
    input: { tillId: string; accountNumber: string; amountMinor: string },
    idempotencyKey: string,
  ) {
    return this.send<DepositQuote>('POST', '/cash-deposit-quotes', {
      idempotencyKey,
      body: {
        till_id: input.tillId,
        account_number: input.accountNumber,
        amount_minor: input.amountMinor,
      },
    });
  }
  /** The operator's own PIN, for this deposit only. */
  verifyDepositPin(quoteId: string, pin: string) {
    return this.send<DepositProof>('POST', `/cash-deposit-quotes/${quoteId}/pin-verifications`, {
      body: { pin },
    });
  }
  deposit(proof: DepositRequest, idempotencyKey: string) {
    return this.send<Deposit>('POST', '/cash-operations', {
      idempotencyKey,
      body: { kind: 'DEPOSIT', ...proof, cash_counted: true },
    });
  }
  operation(id: string) {
    return this.send<CashOperation>('GET', `/cash-operations/${id}`);
  }

  // ---- withdrawals (spec ch. 11 "Retrait d'espèces") ----
  pendingWithdrawals(pointId: string) {
    return this.send<{ withdrawals: Withdrawal[] }>('GET', `/agent-points/${pointId}/withdrawals`);
  }
  accept(operationId: string, tillId: string, code: string) {
    return this.send<Withdrawal>('POST', `/cash-operations/${operationId}/accept`, {
      body: { till_id: tillId, withdrawal_code: code },
    });
  }
  startDelivery(operationId: string) {
    return this.send<Withdrawal>('POST', `/cash-operations/${operationId}/delivery-start`);
  }
  confirmDelivery(operationId: string) {
    return this.send<Withdrawal>('POST', `/cash-operations/${operationId}/delivery-confirm`, {
      body: { cash_handed_over: true },
    });
  }

  // ---- disputes (spec ch. 23) ----
  reportUncertainDelivery(operationId: string, description: string, idempotencyKey: string) {
    return this.send<Dispute>('POST', '/disputes', {
      idempotencyKey,
      body: { category: 'CASH_DELIVERY_UNCERTAIN', cash_operation_id: operationId, description },
    });
  }
}

export function isWithdrawal(op: CashOperation): op is Withdrawal {
  return op.kind === 'WITHDRAWAL';
}

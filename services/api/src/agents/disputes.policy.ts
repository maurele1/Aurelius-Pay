/**
 * Dispute categories (spec ch. 23 "Typologie de litiges", ADR-0009, ADR-0022). Each category says
 * what it is about, the evidence asked from the customer, the team that handles it and the
 * resolutions that exist. Response times and the recourse wording are not decided (DEC-17): they
 * are reported as NOT_CONFIGURED, never invented. No category promises an automatic refund.
 */
export const DISPUTE_CATEGORIES = [
  'DEPOSIT_NOT_CREDITED',
  'CASH_NOT_RECEIVED',
  'INCORRECT_AMOUNT',
  'CASH_DELIVERY_UNCERTAIN',
  'DUPLICATE_PAYMENT',
  'WRONG_BENEFICIARY',
  'BILL_NOT_RECONCILED',
  'UNEXPECTED_FEES',
  'SERVICE_NOT_PROVIDED',
  'ACCOUNT_COMPROMISED',
  'RECOVERY_CONTESTED',
] as const;
export type DisputeCategory = (typeof DISPUTE_CATEGORIES)[number];

/** What a case is about: a cash operation, a payment order of the customer, or neither. */
export type DisputeSubject = 'CASH_OPERATION' | 'PAYMENT_ORDER' | 'OPTIONAL_PAYMENT_ORDER' | 'NONE';

export type Evidence =
  | 'AGENT_POINT'
  | 'TIME'
  | 'AMOUNT'
  | 'RECEIPT_REFERENCE'
  | 'DESCRIPTION'
  | 'OTHER_ORDER_REFERENCE'
  | 'INTENDED_BENEFICIARY'
  | 'BILLER_REFERENCE'
  | 'MERCHANT_EXCHANGES';

export type Resolution =
  | 'CREDIT_UP_TO_AMOUNT'
  | 'CREDIT_UP_TO_FEES_AND_TAXES'
  | 'MERCHANT_REFUND'
  | 'BILLER_RECONCILIATION'
  | 'ACCOUNT_RECOVERY'
  | 'NO_CREDIT'
  | 'REJECTED';

export interface CategoryRule {
  subject: DisputeSubject;
  /** Payment categories: the operation types the order must have (any when absent). */
  operationTypes?: readonly string[];
  evidence: readonly Evidence[];
  /** Advisory: who looks at it; the operations queue is always run by support (ADR-0014). */
  team: 'SUPPORT' | 'FRAUD' | 'FINANCE';
  resolutions: readonly Resolution[];
  /** Opened by the operator of a delivery in doubt, not by the customer. */
  openedBy: 'CUSTOMER' | 'AGENT';
  /** Restricts the customer's own accounts and ends their other sessions at once. */
  protects: boolean;
}

export const CATEGORY_RULES: Record<DisputeCategory, CategoryRule> = {
  DEPOSIT_NOT_CREDITED: {
    subject: 'NONE',
    evidence: ['AGENT_POINT', 'TIME', 'AMOUNT', 'RECEIPT_REFERENCE'],
    team: 'SUPPORT',
    resolutions: ['CREDIT_UP_TO_AMOUNT', 'NO_CREDIT', 'REJECTED'],
    openedBy: 'CUSTOMER',
    protects: false,
  },
  CASH_NOT_RECEIVED: {
    subject: 'CASH_OPERATION',
    evidence: ['DESCRIPTION'],
    team: 'SUPPORT',
    resolutions: ['CREDIT_UP_TO_AMOUNT', 'NO_CREDIT', 'REJECTED'],
    openedBy: 'CUSTOMER',
    protects: false,
  },
  INCORRECT_AMOUNT: {
    subject: 'CASH_OPERATION',
    evidence: ['AMOUNT', 'DESCRIPTION'],
    team: 'SUPPORT',
    resolutions: ['CREDIT_UP_TO_AMOUNT', 'NO_CREDIT', 'REJECTED'],
    openedBy: 'CUSTOMER',
    protects: false,
  },
  CASH_DELIVERY_UNCERTAIN: {
    subject: 'CASH_OPERATION',
    evidence: ['DESCRIPTION'],
    team: 'SUPPORT',
    resolutions: ['CREDIT_UP_TO_AMOUNT', 'NO_CREDIT', 'REJECTED'],
    openedBy: 'AGENT',
    protects: false,
  },
  DUPLICATE_PAYMENT: {
    subject: 'PAYMENT_ORDER',
    evidence: ['OTHER_ORDER_REFERENCE', 'DESCRIPTION'],
    team: 'SUPPORT',
    resolutions: ['MERCHANT_REFUND', 'CREDIT_UP_TO_AMOUNT', 'NO_CREDIT', 'REJECTED'],
    openedBy: 'CUSTOMER',
    protects: false,
  },
  WRONG_BENEFICIARY: {
    subject: 'PAYMENT_ORDER',
    evidence: ['INTENDED_BENEFICIARY', 'DESCRIPTION'],
    team: 'SUPPORT',
    resolutions: ['MERCHANT_REFUND', 'CREDIT_UP_TO_AMOUNT', 'NO_CREDIT', 'REJECTED'],
    openedBy: 'CUSTOMER',
    protects: false,
  },
  BILL_NOT_RECONCILED: {
    subject: 'PAYMENT_ORDER',
    operationTypes: ['BILL_PAYMENT'],
    evidence: ['BILLER_REFERENCE', 'DESCRIPTION'],
    team: 'FINANCE',
    resolutions: ['BILLER_RECONCILIATION', 'CREDIT_UP_TO_AMOUNT', 'NO_CREDIT', 'REJECTED'],
    openedBy: 'CUSTOMER',
    protects: false,
  },
  UNEXPECTED_FEES: {
    subject: 'PAYMENT_ORDER',
    evidence: ['DESCRIPTION'],
    team: 'SUPPORT',
    resolutions: ['CREDIT_UP_TO_FEES_AND_TAXES', 'NO_CREDIT', 'REJECTED'],
    openedBy: 'CUSTOMER',
    protects: false,
  },
  SERVICE_NOT_PROVIDED: {
    subject: 'PAYMENT_ORDER',
    operationTypes: ['MERCHANT_PAYMENT', 'BILL_PAYMENT'],
    evidence: ['MERCHANT_EXCHANGES', 'DESCRIPTION'],
    team: 'SUPPORT',
    // Spec ch. 23: no automatic refund promised; the merchant refunds, or support decides.
    resolutions: ['MERCHANT_REFUND', 'CREDIT_UP_TO_AMOUNT', 'NO_CREDIT', 'REJECTED'],
    openedBy: 'CUSTOMER',
    protects: false,
  },
  ACCOUNT_COMPROMISED: {
    subject: 'OPTIONAL_PAYMENT_ORDER',
    evidence: ['DESCRIPTION'],
    team: 'FRAUD',
    resolutions: ['ACCOUNT_RECOVERY', 'CREDIT_UP_TO_AMOUNT', 'NO_CREDIT', 'REJECTED'],
    openedBy: 'CUSTOMER',
    protects: true,
  },
  RECOVERY_CONTESTED: {
    subject: 'NONE',
    evidence: ['DESCRIPTION'],
    team: 'SUPPORT',
    resolutions: ['ACCOUNT_RECOVERY', 'NO_CREDIT', 'REJECTED'],
    openedBy: 'CUSTOMER',
    protects: false,
  },
};

export function isDisputeCategory(v: string): v is DisputeCategory {
  return (DISPUTE_CATEGORIES as readonly string[]).includes(v);
}

/** The reason written when a compromised-account case restricts an account. */
export function restrictionReason(disputeReference: string): string {
  return `ACCOUNT_COMPROMISED ${disputeReference}`;
}

/** GET /disputes/categories: the catalogue the app shows before a case is opened. */
export function categoryCatalogue() {
  return {
    categories: DISPUTE_CATEGORIES.filter((c) => CATEGORY_RULES[c].openedBy === 'CUSTOMER').map(
      (category) => {
        const r = CATEGORY_RULES[category];
        return {
          category,
          subject: r.subject,
          operation_types: r.operationTypes ?? null,
          evidence: r.evidence,
          team: r.team,
          resolutions: r.resolutions,
          protective_measures: r.protects ? ['ACCOUNT_RESTRICTED', 'OTHER_SESSIONS_ENDED'] : [],
          automatic_refund: false,
          // DEC-17 (complaints): response times and recourse are not decided yet.
          response_time: { status: 'NOT_CONFIGURED', decision: 'DEC-17' },
        };
      },
    ),
  };
}

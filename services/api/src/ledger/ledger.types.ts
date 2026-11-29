/** Spec ch. 15 account families, mirrored from the ledger.account_family enum. */
export const ACCOUNT_FAMILIES = [
  'PROTECTED_BANK_ASSET',
  'CUSTOMER_LIABILITY',
  'BUSINESS_LIABILITY',
  'AGENT_LIABILITY',
  'GROUP_FUNDS',
  'SETTLEMENT_IN_PROGRESS',
  'TAX_PAYABLE',
  'FEE_REVENUE',
  'AGENT_COMMISSION_EXPENSE',
  'SUSPENSE',
  'LOSSES_AND_RETURNS',
] as const;
export type AccountFamily = (typeof ACCOUNT_FAMILIES)[number];

export type Side = 'DEBIT' | 'CREDIT';

/** ISO 4217 code. Only currencies seeded in ledger.currencies are accepted by the database. */
export type CurrencyCode = string;

/** Business date in the legal entity's local calendar, YYYY-MM-DD. */
export type BusinessDate = string;

export interface OpenAccountInput {
  legalEntity: string;
  currency: CurrencyCode;
  family: AccountFamily;
  /** Unique per legal entity and currency, e.g. "FEE_REVENUE" or "WALLET:<id>". */
  code: string;
  ownerRef?: string;
  /** Never allowed for holder families (customers, businesses, agents, groups). */
  allowNegative?: boolean;
}

export interface PostingLine {
  accountId: string;
  side: Side;
  /** Integer minor units (XAF: 10000n = 10 000 FCFA). Always > 0. */
  amountMinor: bigint;
  businessRef?: string;
}

export interface PostInput {
  /** Unique; the same reference and content is a replay, different content is a conflict. */
  reference: string;
  legalEntity: string;
  currency: CurrencyCode;
  businessDate: BusinessDate;
  originOrderRef?: string;
  lines: readonly PostingLine[];
  /** A correction is always a new transaction linked to the one it corrects. */
  corrects?: { transactionId: string; reason: string };
}

export interface PostResult {
  transactionId: string;
  replayed: boolean;
}

export interface HoldInput {
  reference: string;
  accountId: string;
  amountMinor: bigint;
  orderRef: string;
  reason: string;
  expiresAt?: Date;
}

export interface HoldResult {
  holdId: string;
  replayed: boolean;
}

export interface CaptureHoldInput {
  holdId: string;
  reference: string;
  businessDate: BusinessDate;
  /** Must debit the held account by exactly the held amount. */
  lines: readonly PostingLine[];
}

export interface Balance {
  accountId: string;
  currency: CurrencyCode;
  postedMinor: bigint;
  heldMinor: bigint;
  /** posted - held. Holds are not subtracted a second time once captured. */
  availableMinor: bigint;
}

export interface BalanceDiscrepancy {
  accountId: string;
  projectedPosted: bigint;
  computedPosted: bigint;
  projectedHeld: bigint;
  computedHeld: bigint;
}

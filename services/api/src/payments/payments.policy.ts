/**
 * PLACEHOLDER payment policy values (simulation stage). Each one is logged in
 * docs/decisions/README.md and must be replaced by an approved value before go-live.
 * Amounts are XAF minor units (XAF has no decimals).
 */
export const PAYMENTS_POLICY = {
  /** Spec ch. 27 "Durée des devis". */
  quoteTtlSeconds: 5 * 60,
  /** Lifetime of a PIN verification token and its passkey challenge. */
  proofTtlSeconds: 2 * 60,
  beneficiaryLookupTtlSeconds: 10 * 60,
  /** Anti-enumeration: lookups per user per hour. */
  beneficiaryLookupsPerHour: 30,
  /** Funds held while a risk review is pending (review itself arrives in Phase 8). */
  reviewHoldSeconds: 72 * 3600,
  /** An Idempotency-Key in progress is retaken after this delay (crashed request). */
  idempotencyLockSeconds: 60,
  /** Product choice, not regulatory: favorites per customer. */
  maxFavorites: 50,
  /** Business day and limit periods. */
  timeZone: 'Africa/Douala',
} as const;

/** DEC-07 open: PLACEHOLDER limits per currency. A currency without limits cannot be debited. */
export const LIMITS_POLICY: Readonly<
  Record<string, { perOperationMinor: bigint; dailyMinor: bigint; monthlyMinor: bigint }>
> = {
  XAF: { perOperationMinor: 500_000n, dailyMinor: 1_000_000n, monthlyMinor: 3_000_000n },
};

/** DEC-10 open: PLACEHOLDER risk thresholds (spec ch. 16). Never shown to clients. */
export const RISK_POLICY = {
  version: 'risk-placeholder-v1',
  /** "Compte presque vidé": less than this share of the available balance would remain… */
  nearDrainRemainingBp: 1_000,
  /** …and the debit is at least this large (small accounts are not blocked). */
  nearDrainMinTotalMinor: 20_000n,
  /** First payment to this beneficiary at or above this total needs a fresh passkey login. */
  newBeneficiaryStepUpMinor: 100_000n,
  /** After recovery, PIN change or a new device, debits at or above this go to review… */
  recentSecurityChangeReviewMinor: 50_000n,
  /** …during this window. */
  recentSecurityChangeSeconds: 24 * 3600,
  /** Cumulative debits (including this one) above these amounts go to review. */
  velocity1hReviewMinor: 300_000n,
  velocity24hReviewMinor: 750_000n,
} as const;

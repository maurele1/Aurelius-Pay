/**
 * PLACEHOLDER refund values (simulation stage). Each one is logged in docs/decisions/README.md and
 * must be replaced by an approved value before go-live. Amounts are XAF minor units.
 */
export const REFUNDS_POLICY = {
  /**
   * Above this refund amount (strictly), the person who prepared it can never approve it: a second
   * owner or manager does, with their own PIN (Marc's decision 3, 2026-11-29). A currency without a
   * threshold cannot be refunded.
   */
  secondApproverAboveMinor: { XAF: 100_000n } as Readonly<Record<string, bigint>>,
  /** A refund quote must become an order within this delay. */
  quoteTtlSeconds: 15 * 60,
  /** A refund order waits this long for its approval, then expires (nothing is debited). */
  orderTtlSeconds: 72 * 3600,
} as const;

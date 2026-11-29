/**
 * PLACEHOLDER agent values (simulation stage, Marc's decisions 2, 5 and 6 of the Phase 6 plan).
 * Each one is logged in docs/decisions/README.md and must be replaced by an approved value before
 * go-live. These are not regulatory limits. Amounts are XAF minor units (XAF has no decimals).
 */
export const AGENTS_POLICY = {
  /** A deposit quote must be used within this delay. */
  depositQuoteTtlSeconds: 5 * 60,
  /** Deposit quotes (each one shows a customer's short name) per operator and hour. */
  depositQuotesPerHour: 60,
  /** A variance (counted − expected) larger than this, either way, needs a second person. */
  tillVarianceReviewAboveMinor: { XAF: 5_000n } as Readonly<Record<string, bigint>>,
  /** A liquidity request above this needs a second owner or supervisor. */
  liquiditySecondApproverAboveMinor: { XAF: 1_000_000n } as Readonly<Record<string, bigint>>,
} as const;

/**
 * DEC-07 / DEC-08 open: PLACEHOLDER agent limits (spec ch. 11: per operation, per day, per till
 * and per operator). A currency without limits cannot be served.
 */
export const AGENT_LIMITS_POLICY: Readonly<
  Record<
    string,
    {
      perOperationMinor: bigint;
      pointDailyMinor: bigint;
      tillMinor: bigint;
      operatorDailyMinor: bigint;
    }
  >
> = {
  XAF: {
    perOperationMinor: 500_000n,
    pointDailyMinor: 5_000_000n,
    tillMinor: 2_000_000n,
    operatorDailyMinor: 2_000_000n,
  },
};

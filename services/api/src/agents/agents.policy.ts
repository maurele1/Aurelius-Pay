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
 * and per operator), per country and currency of the agent ("CM:XAF"). A country without its own
 * limits cannot be served (ADR-0026).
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
  'CM:XAF': {
    perOperationMinor: 500_000n,
    pointDailyMinor: 5_000_000n,
    tillMinor: 2_000_000n,
    operatorDailyMinor: 2_000_000n,
  },
};

export function agentLimitsFor(country: string, currency: string) {
  return AGENT_LIMITS_POLICY[`${country}:${currency}`];
}

/**
 * PLACEHOLDER withdrawal values (Phase 6 decision 5, spec ch. 27 "durée des codes de retrait").
 * Logged in docs/decisions/README.md; not regulatory values.
 */
export const WITHDRAWALS_POLICY = {
  /** A withdrawal quote must be confirmed within this delay. */
  quoteTtlSeconds: 5 * 60,
  /** Withdrawal quotes per customer and hour. */
  quotesPerHour: 20,
  /** The withdrawal code: digits, validity before acceptance, attempts per withdrawal. */
  codeDigits: 8,
  codeTtlSeconds: 10 * 60,
  codeAttempts: 5,
  /** Wrong codes an operator may enter per hour, all withdrawals together. */
  operatorCodeFailuresPerHour: 20,
} as const;

/**
 * PLACEHOLDER top-up policy values (simulation stage, ADR-0029). Each one is logged in
 * docs/decisions/README.md and must be replaced by an approved value before go-live (DEC-07 for
 * limits, DEC-11 for the providers). Amounts are minor units of the currency of each entry.
 */
export const TOPUPS_POLICY = {
  /** How long a top-up quote may be started (same as payment quotes). */
  quoteTtlSeconds: 5 * 60,
  /** Top-up quotes per customer per hour (each one is priced and stored). */
  quotesPerHour: 20,
  /** Top-ups waiting for the payer's approval at the same time, per account. */
  maxPendingPerAccount: 3,
} as const;

/**
 * DEC-07 open: PLACEHOLDER top-up limits per country and currency ("CM:XAF"), counted on top-ups
 * started (pending or credited) in the account's day. A country without its own entry cannot be
 * topped up (PRICING_NOT_CONFIGURED), like payments (ADR-0026).
 */
export const TOPUP_LIMITS: Readonly<
  Record<string, { perOperationMinor: bigint; dailyMinor: bigint }>
> = {
  'CM:XAF': { perOperationMinor: 500_000n, dailyMinor: 1_000_000n },
};

export function topupLimitsFor(country: string, currency: string) {
  return TOPUP_LIMITS[`${country}:${currency}`];
}

/**
 * PLACEHOLDER inbound-transfer policy (ADR-0031): a partner's quote stays valid 15 minutes, and an
 * inbound transfer uses the same per-operation and daily limit values as a top-up (counted on its
 * own credited transfers), until DEC-07 sets the real ones.
 */
export const INBOUND_POLICY = {
  quoteTtlSeconds: 15 * 60,
} as const;

export function inboundLimitsFor(country: string, currency: string) {
  return TOPUP_LIMITS[`${country}:${currency}`];
}

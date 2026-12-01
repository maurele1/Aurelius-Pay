/**
 * PLACEHOLDER values for payment requests (ADR-0019), logged in docs/decisions/README.md. They are
 * product choices for the simulation, not regulatory values.
 */
export const REQUESTS_POLICY = {
  /** Creation attempts per creator per hour (successful or not: no probing of AP codes). */
  createsPerHour: 20,
  /** Open requests at once from one creator to one payer. */
  openPerPair: 3,
  defaultTtlSeconds: 24 * 3600,
  maxTtlSeconds: 7 * 24 * 3600,
  minTtlSeconds: 5 * 60,
} as const;

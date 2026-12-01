/**
 * PLACEHOLDER values for proximity sessions (ADR-0020), logged in docs/decisions/README.md. They
 * are product choices for the simulation, not regulatory values.
 */
export const PROXIMITY_POLICY = {
  /** To be joined after it opens, then to choose the roles after the two are paired. */
  pairingSeconds: 120,
  /** To create the payment order once the direction is set (the PIN may come after). */
  paymentWindowSeconds: 300,
  /** Sessions opened per person per hour. */
  createsPerHour: 30,
  /** Join attempts per person per hour, found or not (no probing of references). */
  joinsPerHour: 30,
} as const;

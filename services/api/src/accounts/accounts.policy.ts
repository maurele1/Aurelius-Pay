/**
 * PLACEHOLDERS (simulation stage), logged in docs/decisions/README.md.
 * - Legal entity: AURELIUS_SIM until DEC-05 (operating entity and partner bank).
 * - Countries where an account can be opened: CM only until DEC-20.
 * - KYC levels and limits: not configured (DEC-07); no limit value is invented.
 */
export const SIMULATED_LEGAL_ENTITY = 'AURELIUS_SIM';
export const OPENING_COUNTRIES: Readonly<Record<string, { currency: string }>> = {
  CM: { currency: 'XAF' },
};
/** Placeholder until the real terms exist. */
export const CURRENT_TERMS_VERSION = '2026-11-draft';

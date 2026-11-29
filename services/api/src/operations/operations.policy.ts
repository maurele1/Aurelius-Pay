/**
 * PLACEHOLDER operations values (simulation stage, Phase 8 plan approved by Marc on 2026-11-29).
 * Each one is logged in docs/decisions/README.md and must be confirmed before go-live.
 */
export const OPERATIONS_POLICY = {
  /** A two-person request not decided within this time expires. */
  requestTtlSeconds: 7 * 24 * 3600,
  /** Fewer access administrators would make two-person approvals impossible. */
  minAccessAdmins: 2,
} as const;

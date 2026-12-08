/**
 * PLACEHOLDER operations values (simulation stage, Phase 8 plan approved by Marc on 2026-11-29).
 * Each one is logged in docs/decisions/README.md and must be confirmed before go-live.
 */
export const OPERATIONS_POLICY = {
  /** A two-person request not decided within this time expires. */
  requestTtlSeconds: 7 * 24 * 3600,
  /** Fewer access administrators would make two-person approvals impossible. */
  minAccessAdmins: 2,
  /** A reconciliation item should be resolved within this time (its due date). */
  reconciliationDueSeconds: 2 * 24 * 3600,
  /**
   * The daily ledger check covers the accounting day that just ended (time zone in
   * app.platform_settings, ADR-0026), from this local time.
   */
  ledgerCheckLocalTime: '00:30',
  /** Rows in one audit page and in one CSV export. */
  auditPageSize: 100,
  auditExportMaxRows: 10_000,
} as const;

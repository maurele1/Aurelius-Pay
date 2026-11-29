/**
 * PLACEHOLDER payroll values (simulation stage, Phase 7 plan approved by Marc on 2026-11-29). Each
 * one is logged in docs/decisions/README.md and must be replaced by an approved value before
 * go-live.
 */
export const PAYROLL_POLICY = {
  /** At most this many lines per uploaded file. */
  maxLines: 500,
  /** An uploaded file larger than this is refused before it is read. */
  maxFileBytes: 1024 * 1024,
  /** An approved version can be paid during this delay; then a new version is needed. */
  payableDays: 30,
  /** At most this many line errors are listed in a refused upload. */
  maxListedErrors: 50,
} as const;

/** The columns of the payroll file, in this order (spec ch. 8: a documented format). */
export const PAYROLL_COLUMNS = ['reference_ligne', 'numero_aurelius', 'montant', 'devise'] as const;
/** Optional fifth column: the reason of an explicit regularization (spec ch. 8). */
export const PAYROLL_REASON_COLUMN = 'motif';

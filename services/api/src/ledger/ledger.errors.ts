/**
 * Ledger error codes. INSUFFICIENT_FUNDS, IDEMPOTENCY_CONFLICT and ACCOUNT_RESTRICTED are the public
 * codes of spec ch. 18; the others are internal and must not reach a client as-is.
 */
export const LEDGER_ERROR_CODES = {
  AP001: 'INSUFFICIENT_FUNDS',
  AP002: 'IDEMPOTENCY_CONFLICT',
  AP003: 'LEDGER_INVALID_POSTING',
  AP004: 'ACCOUNT_RESTRICTED',
  AP005: 'HOLD_NOT_ACTIVE',
  AP006: 'LEDGER_IMMUTABLE',
} as const;

export type LedgerErrorCode = (typeof LEDGER_ERROR_CODES)[keyof typeof LEDGER_ERROR_CODES];

export class LedgerError extends Error {
  constructor(
    readonly code: LedgerErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'LedgerError';
  }
}

interface PgErrorLike {
  code?: unknown;
  message?: unknown;
}

/** Converts a PostgreSQL error raised by the ledger functions into a typed LedgerError. */
export function toLedgerError(err: unknown): unknown {
  const pgErr = err as PgErrorLike;
  if (typeof pgErr?.code !== 'string') return err;
  const code =
    pgErr.code in LEDGER_ERROR_CODES
      ? LEDGER_ERROR_CODES[pgErr.code as keyof typeof LEDGER_ERROR_CODES]
      : // CHECK / FK / NOT NULL violations are database backstops behind the functions' own checks.
        ['23514', '23503', '23502', '22P02', '22003', '22007', '22008'].includes(pgErr.code)
        ? 'LEDGER_INVALID_POSTING'
        : undefined;
  if (!code) return err;
  return new LedgerError(code, String(pgErr.message), { cause: err });
}

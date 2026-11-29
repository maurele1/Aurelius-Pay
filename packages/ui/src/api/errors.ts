/** Error codes of spec ch. 18, plus OFFLINE when the server could not be reached at all. */
export type ErrorCode = string;

export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly status: number,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
  }

  /** No answer from the server: the outcome is unknown, never "failed". */
  get offline(): boolean {
    return this.code === 'OFFLINE';
  }

  get accessDenied(): boolean {
    return this.code === 'PERMISSION_DENIED';
  }
}

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}

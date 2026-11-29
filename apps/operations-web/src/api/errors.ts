/** An API error envelope, or OFFLINE when the request never got an answer. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    /** The envelope's details (reasons, fields, amounts); never shown as server text. */
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }

  static offline(): AppError {
    return new AppError('OFFLINE', 0, 'Network unreachable');
  }
}

export const isAppError = (e: unknown): e is AppError => e instanceof AppError;

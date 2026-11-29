/** An API error envelope, or OFFLINE when the request never got an answer. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }

  static offline(): AppError {
    return new AppError('OFFLINE', 0, 'Network unreachable');
  }
}

export const isAppError = (e: unknown): e is AppError => e instanceof AppError;

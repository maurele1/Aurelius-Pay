/** Minimal structured logger. Callers pass identifiers only: never names, amounts, PINs or tokens. */
export interface Log {
  info(message: string, fields?: Record<string, string | number>): void;
  warn(message: string, fields?: Record<string, string | number>): void;
}

export const stdoutLog: Log = {
  info: (message, fields) => write('info', message, fields),
  warn: (message, fields) => write('warn', message, fields),
};

function write(level: string, message: string, fields?: Record<string, string | number>): void {
  process.stdout.write(
    `${JSON.stringify({ at: new Date().toISOString(), level, service: 'workers', message, ...fields })}\n`,
  );
}

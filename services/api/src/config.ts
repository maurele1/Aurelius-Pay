export const APP_ENVS = ['development', 'test', 'staging', 'production'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

/** Local docker-compose database. Only used as a default outside staging/production. */
export const LOCAL_DATABASE_URL = 'postgres://aurelius:aurelius_dev@localhost:5432/aurelius';

export interface AppConfig {
  readonly appEnv: AppEnv;
  readonly port: number;
  /** Connection string; the password must come from the secret manager outside local dev. */
  readonly databaseUrl: string;
  /** PostgreSQL role the API acts as. Grants are defined in database/migrations. */
  readonly databaseRole: string;
}

/**
 * Reads and validates configuration from the environment.
 * Fails fast on invalid values instead of guessing a default for production-relevant settings.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const appEnv = env['APP_ENV'] ?? 'development';
  if (!isAppEnv(appEnv)) {
    throw new Error(`Invalid APP_ENV "${appEnv}". Expected one of: ${APP_ENVS.join(', ')}`);
  }

  const rawPort = env['PORT'] ?? '3000';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT "${rawPort}"`);
  }

  const isLocal = appEnv === 'development' || appEnv === 'test';
  const databaseUrl = env['DATABASE_URL'] ?? (isLocal ? LOCAL_DATABASE_URL : undefined);
  if (!databaseUrl) {
    throw new Error(`DATABASE_URL is required when APP_ENV=${appEnv}`);
  }

  const databaseRole = env['DATABASE_ROLE'] ?? 'aurelius_app';
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(databaseRole)) {
    throw new Error('Invalid DATABASE_ROLE');
  }

  return { appEnv, port, databaseUrl, databaseRole };
}

function isAppEnv(value: string): value is AppEnv {
  return (APP_ENVS as readonly string[]).includes(value);
}

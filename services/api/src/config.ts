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
  /** Server-side secret mixed into PIN and backup-code verifiers. From the secret manager. */
  readonly pinPepper: Buffer;
  readonly pinPepperVersion: number;
  /** Server-side key that signs payment links (HMAC). From the secret manager. */
  readonly paymentLinkKey: Buffer;
  readonly webauthn: {
    readonly rpId: string;
    readonly rpName: string;
    /** Every accepted origin: the customer app's and the Business portal's. */
    readonly origins: readonly string[];
    /** Origins of the Business portal (apps/business-web): a login there opens a BUSINESS session. */
    readonly businessOrigins: readonly string[];
  };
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

  const rawPepper = env['PIN_PEPPER'];
  if (!rawPepper) {
    throw new Error('PIN_PEPPER is required (base64, at least 32 random bytes)');
  }
  const pinPepper = Buffer.from(rawPepper, 'base64');
  if (pinPepper.length < 32) {
    throw new Error('PIN_PEPPER must decode to at least 32 bytes');
  }
  const pinPepperVersion = Number(env['PIN_PEPPER_VERSION'] ?? '1');
  if (!Number.isInteger(pinPepperVersion) || pinPepperVersion < 1 || pinPepperVersion > 32767) {
    throw new Error('Invalid PIN_PEPPER_VERSION');
  }

  const rawLinkKey = env['PAYMENT_LINK_KEY'];
  if (!rawLinkKey) {
    throw new Error('PAYMENT_LINK_KEY is required (base64, at least 32 random bytes)');
  }
  const paymentLinkKey = Buffer.from(rawLinkKey, 'base64');
  if (paymentLinkKey.length < 32) {
    throw new Error('PAYMENT_LINK_KEY must decode to at least 32 bytes');
  }
  if (paymentLinkKey.equals(pinPepper)) {
    throw new Error('PAYMENT_LINK_KEY must differ from PIN_PEPPER');
  }

  const rpId = env['WEBAUTHN_RP_ID'] ?? (isLocal ? 'localhost' : undefined);
  const rawOrigins = env['WEBAUTHN_ORIGINS'] ?? (isLocal ? 'http://localhost:8081' : undefined);
  if (!rpId || !rawOrigins) {
    throw new Error(`WEBAUTHN_RP_ID and WEBAUTHN_ORIGINS are required when APP_ENV=${appEnv}`);
  }
  const split = (raw: string) =>
    raw
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
  const businessOrigins = split(
    env['WEBAUTHN_BUSINESS_ORIGINS'] ?? (isLocal ? 'http://localhost:3001' : ''),
  );
  const origins = [...new Set([...split(rawOrigins), ...businessOrigins])];
  if (businessOrigins.some((o) => o.startsWith(SIMULATED_PASSKEY_SCHEME))) {
    throw new Error('The Business portal uses real WebAuthn: no simulated origin there');
  }
  // The customer app's SIMULATED passkey (development only) signs with this origin scheme.
  if (appEnv === 'production' && origins.some((o) => o.startsWith(SIMULATED_PASSKEY_SCHEME))) {
    throw new Error('Simulated passkey origins are refused when APP_ENV=production');
  }

  return {
    appEnv,
    port,
    databaseUrl,
    databaseRole,
    pinPepper,
    pinPepperVersion,
    paymentLinkKey,
    webauthn: {
      rpId,
      rpName: env['WEBAUTHN_RP_NAME'] ?? 'AURELIUS PAY',
      origins,
      businessOrigins,
    },
  };
}

/** Origin scheme of the customer app's simulated passkey (apps/customer-mobile). */
export const SIMULATED_PASSKEY_SCHEME = 'aurelius-sim:';

function isAppEnv(value: string): value is AppEnv {
  return (APP_ENVS as readonly string[]).includes(value);
}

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
  /**
   * The pepper used before the last rotation, kept until every PIN made with it has been used once
   * (each is then re-derived with the current pepper). Absent: no rotation in progress.
   */
  readonly previousPinPepper: { readonly version: number; readonly key: Buffer } | null;
  /** Server-side key that signs payment links (HMAC). From the secret manager. */
  readonly paymentLinkKey: Buffer;
  /**
   * SIMULATION: key with which the simulated bank signs its settlement notices (liquidity of
   * agents, ADR-0008). Absent: settlement notices are refused. Refused when APP_ENV=production.
   */
  readonly simulatedBankKey: Buffer | null;
  /** SIMULATION: key of the simulated funding providers' signed notices (ADR-0028); never in production. */
  readonly simulatedFundingKey: Buffer | null;
  /**
   * Calls per minute that one client may make to one public endpoint (sign-up, login, recovery…).
   * PLACEHOLDER (docs/decisions/README.md); tests raise it.
   */
  readonly publicRateLimitPerMinute: number;
  /**
   * Reverse proxies in front of the API whose X-Forwarded-For is trusted to give the client
   * address (0: none, the socket address is used).
   */
  readonly trustProxyHops: number;
  /**
   * Brand name shown to people (passkey prompt, bank transfer beneficiary label). DEC-01 is
   * provisional, so the name is configuration (BRAND_NAME), never written into the code.
   */
  readonly brandName: string;
  readonly webauthn: {
    readonly rpId: string;
    readonly rpName: string;
    /** Every accepted origin: the customer app's and the Business portal's. */
    readonly origins: readonly string[];
    /** Origins of the Business portal (apps/business-web): a login there opens a BUSINESS session. */
    readonly businessOrigins: readonly string[];
    /** Origins of the agent app (apps/agent-mobile): a login there opens an AGENT session. */
    readonly agentOrigins: readonly string[];
    /** Origins of the operations portal (apps/operations-web): staff only, OPERATIONS sessions. */
    readonly operationsOrigins: readonly string[];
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
  let previousPinPepper: AppConfig['previousPinPepper'] = null;
  const rawPrevious = env['PIN_PEPPER_PREVIOUS'];
  if (rawPrevious) {
    const key = Buffer.from(rawPrevious, 'base64');
    if (key.length < 32) {
      throw new Error('PIN_PEPPER_PREVIOUS must decode to at least 32 bytes');
    }
    const version = Number(env['PIN_PEPPER_PREVIOUS_VERSION']);
    if (!Number.isInteger(version) || version < 1 || version >= pinPepperVersion) {
      throw new Error(
        'PIN_PEPPER_PREVIOUS_VERSION must be a whole number below PIN_PEPPER_VERSION',
      );
    }
    if (key.equals(pinPepper)) {
      throw new Error('PIN_PEPPER_PREVIOUS must differ from PIN_PEPPER');
    }
    previousPinPepper = { version, key };
  }

  const rawLinkKey = env['PAYMENT_LINK_KEY'];
  if (!rawLinkKey) {
    throw new Error('PAYMENT_LINK_KEY is required (base64, at least 32 random bytes)');
  }
  const paymentLinkKey = Buffer.from(rawLinkKey, 'base64');
  if (paymentLinkKey.length < 32) {
    throw new Error('PAYMENT_LINK_KEY must decode to at least 32 bytes');
  }
  if (paymentLinkKey.equals(pinPepper) || previousPinPepper?.key.equals(paymentLinkKey)) {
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
  const agentOrigins = split(
    env['WEBAUTHN_AGENT_ORIGINS'] ?? (isLocal ? SIMULATED_AGENT_ORIGIN : ''),
  );
  const operationsOrigins = split(
    env['WEBAUTHN_OPERATIONS_ORIGINS'] ?? (isLocal ? 'http://localhost:3002' : ''),
  );
  const customerOrigins = split(rawOrigins);
  // An origin opens one audience only: a login can never be read as another app's.
  const all = [...customerOrigins, ...businessOrigins, ...agentOrigins, ...operationsOrigins];
  if (new Set(all).size !== all.length) {
    throw new Error(
      'A WebAuthn origin belongs to one app only (customer, business, agent or operations)',
    );
  }
  const origins = all;
  if (businessOrigins.some((o) => o.startsWith(SIMULATED_PASSKEY_SCHEME))) {
    throw new Error('The Business portal uses real WebAuthn: no simulated origin there');
  }
  if (operationsOrigins.some((o) => o.startsWith(SIMULATED_PASSKEY_SCHEME))) {
    throw new Error('The operations portal uses real WebAuthn: no simulated origin there');
  }
  // The customer app's SIMULATED passkey (development only) signs with this origin scheme.
  if (appEnv === 'production' && origins.some((o) => o.startsWith(SIMULATED_PASSKEY_SCHEME))) {
    throw new Error('Simulated passkey origins are refused when APP_ENV=production');
  }
  // Passkeys are bound to their origin: in production, https only (or an Android app's signature).
  if (
    appEnv === 'production' &&
    origins.some((o) => !o.startsWith('https://') && !o.startsWith('android:apk-key-hash:'))
  ) {
    throw new Error('WebAuthn origins must use https when APP_ENV=production');
  }

  const rawRate = env['PUBLIC_RATE_LIMIT_PER_MINUTE'] ?? '30';
  const publicRateLimitPerMinute = Number(rawRate);
  if (!Number.isInteger(publicRateLimitPerMinute) || publicRateLimitPerMinute < 1) {
    throw new Error(`Invalid PUBLIC_RATE_LIMIT_PER_MINUTE "${rawRate}"`);
  }
  const rawHops = env['TRUST_PROXY_HOPS'] ?? '0';
  const trustProxyHops = Number(rawHops);
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 5) {
    throw new Error(`Invalid TRUST_PROXY_HOPS "${rawHops}"`);
  }

  const rawBankKey = env['SIMULATED_BANK_KEY'];
  let simulatedBankKey: Buffer | null = null;
  if (rawBankKey) {
    if (appEnv === 'production') {
      throw new Error('SIMULATED_BANK_KEY is refused when APP_ENV=production (simulated bank)');
    }
    simulatedBankKey = Buffer.from(rawBankKey, 'base64');
    if (simulatedBankKey.length < 32) {
      throw new Error('SIMULATED_BANK_KEY must decode to at least 32 bytes');
    }
    if (
      simulatedBankKey.equals(pinPepper) ||
      simulatedBankKey.equals(paymentLinkKey) ||
      previousPinPepper?.key.equals(simulatedBankKey)
    ) {
      throw new Error('SIMULATED_BANK_KEY must differ from the other keys');
    }
  }

  const rawFundingKey = env['SIMULATED_FUNDING_KEY'];
  let simulatedFundingKey: Buffer | null = null;
  if (rawFundingKey) {
    if (appEnv === 'production') {
      throw new Error(
        'SIMULATED_FUNDING_KEY is refused when APP_ENV=production (simulated funding providers)',
      );
    }
    simulatedFundingKey = Buffer.from(rawFundingKey, 'base64');
    if (simulatedFundingKey.length < 32) {
      throw new Error('SIMULATED_FUNDING_KEY must decode to at least 32 bytes');
    }
    if (
      simulatedFundingKey.equals(pinPepper) ||
      simulatedFundingKey.equals(paymentLinkKey) ||
      (simulatedBankKey !== null && simulatedFundingKey.equals(simulatedBankKey)) ||
      previousPinPepper?.key.equals(simulatedFundingKey)
    ) {
      throw new Error('SIMULATED_FUNDING_KEY must differ from the other keys');
    }
  }

  const brandName = (env['BRAND_NAME'] ?? DEFAULT_BRAND_NAME).trim();
  if (!/^[\p{L}\p{N} .&'’-]{2,40}$/u.test(brandName)) {
    throw new Error("BRAND_NAME must be 2 to 40 letters, digits, spaces or . & ' -");
  }

  return {
    appEnv,
    port,
    databaseUrl,
    databaseRole,
    pinPepper,
    pinPepperVersion,
    previousPinPepper,
    paymentLinkKey,
    simulatedBankKey,
    simulatedFundingKey,
    publicRateLimitPerMinute,
    trustProxyHops,
    brandName,
    webauthn: {
      rpId,
      rpName: env['WEBAUTHN_RP_NAME'] ?? brandName,
      origins,
      businessOrigins,
      agentOrigins,
      operationsOrigins,
    },
  };
}

/** Provisional brand (DEC-01); override with BRAND_NAME without touching the code. */
export const DEFAULT_BRAND_NAME = 'AURELIUS PAY';

/** Origin scheme of the customer app's simulated passkey (apps/customer-mobile). */
export const SIMULATED_PASSKEY_SCHEME = 'aurelius-sim:';

/** Origin of the agent app's simulated passkey (apps/agent-mobile), outside production only. */
export const SIMULATED_AGENT_ORIGIN = 'aurelius-sim://agent-mobile';

function isAppEnv(value: string): value is AppEnv {
  return (APP_ENVS as readonly string[]).includes(value);
}

import { describe, expect, it } from 'vitest';
import { LOCAL_DATABASE_URL, loadConfig } from './config.js';

// Test-only pepper: 32 zero bytes. Real peppers come from the secret manager.
const PEPPER = Buffer.alloc(32).toString('base64');
const LINK_KEY = Buffer.alloc(32, 1).toString('base64');
const base = { PIN_PEPPER: PEPPER, PAYMENT_LINK_KEY: LINK_KEY };

describe('loadConfig', () => {
  it('defaults to development on port 3000 with the local database', () => {
    expect(loadConfig(base)).toMatchObject({
      appEnv: 'development',
      port: 3000,
      databaseUrl: LOCAL_DATABASE_URL,
      databaseRole: 'aurelius_app',
      pinPepperVersion: 1,
      webauthn: {
        rpId: 'localhost',
        origins: [
          'http://localhost:8081',
          'http://localhost:3001',
          'aurelius-sim://agent-mobile',
          'http://localhost:3002',
        ],
        businessOrigins: ['http://localhost:3001'],
        agentOrigins: ['aurelius-sim://agent-mobile'],
        operationsOrigins: ['http://localhost:3002'],
      },
      simulatedBankKey: null,
      simulatedFundingKey: null,
    });
  });

  it('accepts a valid environment, port and database', () => {
    expect(
      loadConfig({
        ...base,
        APP_ENV: 'production',
        PORT: '8080',
        DATABASE_URL: 'postgres://db/x',
        WEBAUTHN_RP_ID: 'aurelius.example',
        WEBAUTHN_ORIGINS: 'https://app.aurelius.example',
      }),
    ).toMatchObject({ appEnv: 'production', port: 8080, databaseUrl: 'postgres://db/x' });
  });

  it.each(['staging', 'production'])('requires DATABASE_URL when APP_ENV=%s', (appEnv) => {
    expect(() => loadConfig({ ...base, APP_ENV: appEnv })).toThrow(/DATABASE_URL is required/);
  });

  it('rejects an unknown APP_ENV', () => {
    expect(() => loadConfig({ ...base, APP_ENV: 'prod' })).toThrow(/Invalid APP_ENV/);
  });

  it.each(['0', '70000', 'abc', '30.5'])('rejects invalid PORT %s', (port) => {
    expect(() => loadConfig({ ...base, PORT: port })).toThrow(/Invalid PORT/);
  });

  it('requires a PIN pepper of at least 32 bytes', () => {
    expect(() => loadConfig({})).toThrow(/PIN_PEPPER is required/);
    expect(() => loadConfig({ PIN_PEPPER: Buffer.alloc(16).toString('base64') })).toThrow(
      /at least 32 bytes/,
    );
  });

  it('requires a payment-link key of at least 32 bytes, distinct from the pepper', () => {
    expect(() => loadConfig({ PIN_PEPPER: PEPPER })).toThrow(/PAYMENT_LINK_KEY is required/);
    expect(() =>
      loadConfig({ PIN_PEPPER: PEPPER, PAYMENT_LINK_KEY: Buffer.alloc(16).toString('base64') }),
    ).toThrow(/at least 32 bytes/);
    expect(() => loadConfig({ PIN_PEPPER: PEPPER, PAYMENT_LINK_KEY: PEPPER })).toThrow(
      /must differ/,
    );
  });

  it('accepts the previous pepper of a rotation, with an older version', () => {
    const previous = Buffer.alloc(32, 2).toString('base64');
    expect(loadConfig(base).previousPinPepper).toBeNull();
    const env = { ...base, PIN_PEPPER_VERSION: '2', PIN_PEPPER_PREVIOUS: previous };
    expect(loadConfig({ ...env, PIN_PEPPER_PREVIOUS_VERSION: '1' }).previousPinPepper).toEqual({
      version: 1,
      key: Buffer.alloc(32, 2),
    });
    expect(() => loadConfig({ ...env, PIN_PEPPER_PREVIOUS_VERSION: '2' })).toThrow(/below/);
    expect(() => loadConfig({ ...env })).toThrow(/below/);
    expect(() =>
      loadConfig({ ...env, PIN_PEPPER_PREVIOUS_VERSION: '1', PIN_PEPPER_PREVIOUS: PEPPER }),
    ).toThrow(/must differ/);
    expect(() =>
      loadConfig({
        ...env,
        PIN_PEPPER_PREVIOUS_VERSION: '1',
        PIN_PEPPER_PREVIOUS: Buffer.alloc(16).toString('base64'),
      }),
    ).toThrow(/at least 32 bytes/);
  });

  it("refuses the customer app's simulated passkey origin in production only", () => {
    const env = {
      ...base,
      DATABASE_URL: 'postgres://db/x',
      WEBAUTHN_RP_ID: 'aurelius.example',
      WEBAUTHN_ORIGINS: 'https://app.aurelius.example, aurelius-sim://customer-mobile',
    };
    expect(() => loadConfig({ ...env, APP_ENV: 'production' })).toThrow(/Simulated passkey/);
    expect(loadConfig({ ...env, APP_ENV: 'staging' }).webauthn.origins).toContain(
      'aurelius-sim://customer-mobile',
    );
  });

  it('accepts only https passkey origins in production (or an Android app signature)', () => {
    const env = {
      ...base,
      APP_ENV: 'production',
      DATABASE_URL: 'postgres://db/x',
      WEBAUTHN_RP_ID: 'aurelius.example',
    };
    expect(() => loadConfig({ ...env, WEBAUTHN_ORIGINS: 'http://app.aurelius.example' })).toThrow(
      /must use https/,
    );
    expect(
      loadConfig({
        ...env,
        WEBAUTHN_ORIGINS: 'https://app.aurelius.example, android:apk-key-hash:abc',
      }).webauthn.origins,
    ).toHaveLength(2);
  });

  it('reads the public rate limit and the trusted proxies, refusing nonsense', () => {
    expect(loadConfig(base)).toMatchObject({ publicRateLimitPerMinute: 30, trustProxyHops: 0 });
    expect(
      loadConfig({ ...base, PUBLIC_RATE_LIMIT_PER_MINUTE: '5', TRUST_PROXY_HOPS: '1' }),
    ).toMatchObject({ publicRateLimitPerMinute: 5, trustProxyHops: 1 });
    expect(() => loadConfig({ ...base, PUBLIC_RATE_LIMIT_PER_MINUTE: '0' })).toThrow(
      /PUBLIC_RATE_LIMIT/,
    );
    expect(() => loadConfig({ ...base, TRUST_PROXY_HOPS: 'all' })).toThrow(/TRUST_PROXY_HOPS/);
  });

  it('adds the Business portal origins to the accepted ones, never a simulated one', () => {
    const env = {
      ...base,
      APP_ENV: 'staging',
      DATABASE_URL: 'postgres://db/x',
      WEBAUTHN_RP_ID: 'aurelius.example',
      WEBAUTHN_ORIGINS: 'https://app.aurelius.example',
    };
    expect(
      loadConfig({ ...env, WEBAUTHN_BUSINESS_ORIGINS: 'https://business.aurelius.example' })
        .webauthn,
    ).toMatchObject({
      origins: ['https://app.aurelius.example', 'https://business.aurelius.example'],
      businessOrigins: ['https://business.aurelius.example'],
    });
    expect(loadConfig(env).webauthn.businessOrigins).toEqual([]);
    expect(() =>
      loadConfig({ ...env, WEBAUTHN_BUSINESS_ORIGINS: 'aurelius-sim://business-web' }),
    ).toThrow(/real WebAuthn/);
  });

  it('gives the agent app its own origins, simulated outside production only', () => {
    const local = loadConfig({ ...base, APP_ENV: 'test' }).webauthn;
    expect(local.agentOrigins).toEqual(['aurelius-sim://agent-mobile']);
    expect(local.origins).toContain('aurelius-sim://agent-mobile');
    const env = {
      ...base,
      DATABASE_URL: 'postgres://db/x',
      WEBAUTHN_RP_ID: 'aurelius.example',
      WEBAUTHN_ORIGINS: 'https://app.aurelius.example',
      WEBAUTHN_AGENT_ORIGINS: 'aurelius-sim://agent-mobile',
    };
    expect(() => loadConfig({ ...env, APP_ENV: 'production' })).toThrow(/Simulated passkey/);
    // One origin, one audience.
    expect(() =>
      loadConfig({
        ...env,
        APP_ENV: 'staging',
        WEBAUTHN_AGENT_ORIGINS: 'https://app.aurelius.example',
      }),
    ).toThrow(/one app only/);
  });

  it('gives the operations portal its own real WebAuthn origins (ADR-0013)', () => {
    const local = loadConfig({ ...base, APP_ENV: 'test' }).webauthn;
    expect(local.operationsOrigins).toEqual(['http://localhost:3002']);
    const env = {
      ...base,
      APP_ENV: 'staging',
      DATABASE_URL: 'postgres://db/x',
      WEBAUTHN_RP_ID: 'aurelius.example',
      WEBAUTHN_ORIGINS: 'https://app.aurelius.example',
    };
    expect(loadConfig(env).webauthn.operationsOrigins).toEqual([]);
    expect(() =>
      loadConfig({ ...env, WEBAUTHN_OPERATIONS_ORIGINS: 'aurelius-sim://operations-web' }),
    ).toThrow(/real WebAuthn/);
    expect(() =>
      loadConfig({ ...env, WEBAUTHN_OPERATIONS_ORIGINS: 'https://app.aurelius.example' }),
    ).toThrow(/one app only/);
  });

  it('accepts the simulated bank key outside production only', () => {
    const key = Buffer.alloc(32, 3).toString('base64');
    expect(loadConfig({ ...base, APP_ENV: 'test' }).simulatedBankKey).toBeNull();
    expect(
      loadConfig({ ...base, APP_ENV: 'test', SIMULATED_BANK_KEY: key }).simulatedBankKey,
    ).toEqual(Buffer.alloc(32, 3));
    expect(() => loadConfig({ ...base, APP_ENV: 'test', SIMULATED_BANK_KEY: PEPPER })).toThrow(
      /must differ/,
    );
    expect(() =>
      loadConfig({
        ...base,
        APP_ENV: 'production',
        DATABASE_URL: 'postgres://db/x',
        WEBAUTHN_RP_ID: 'aurelius.example',
        WEBAUTHN_ORIGINS: 'https://app.aurelius.example',
        SIMULATED_BANK_KEY: key,
      }),
    ).toThrow(/SIMULATED_BANK_KEY is refused/);
  });

  it('accepts the simulated funding key outside production only, distinct from the bank key', () => {
    const key = Buffer.alloc(32, 4).toString('base64');
    expect(loadConfig({ ...base, APP_ENV: 'test' }).simulatedFundingKey).toBeNull();
    expect(
      loadConfig({ ...base, APP_ENV: 'test', SIMULATED_FUNDING_KEY: key }).simulatedFundingKey,
    ).toEqual(Buffer.alloc(32, 4));
    expect(() =>
      loadConfig({ ...base, APP_ENV: 'test', SIMULATED_BANK_KEY: key, SIMULATED_FUNDING_KEY: key }),
    ).toThrow(/must differ/);
    expect(() =>
      loadConfig({
        ...base,
        APP_ENV: 'production',
        DATABASE_URL: 'postgres://db/x',
        WEBAUTHN_RP_ID: 'aurelius.example',
        WEBAUTHN_ORIGINS: 'https://app.aurelius.example',
        SIMULATED_FUNDING_KEY: key,
      }),
    ).toThrow(/SIMULATED_FUNDING_KEY is refused/);
  });

  it('requires WebAuthn settings in production', () => {
    expect(() =>
      loadConfig({ ...base, APP_ENV: 'production', DATABASE_URL: 'postgres://db/x' }),
    ).toThrow(/WEBAUTHN_RP_ID/);
  });

  it('takes the brand name from BRAND_NAME (DEC-01 provisional), also for the passkey prompt', () => {
    expect(loadConfig(base)).toMatchObject({
      brandName: 'AURELIUS PAY',
      webauthn: { rpName: 'AURELIUS PAY' },
    });
    expect(loadConfig({ ...base, BRAND_NAME: 'Nouveau Nom' })).toMatchObject({
      brandName: 'Nouveau Nom',
      webauthn: { rpName: 'Nouveau Nom' },
    });
    expect(
      loadConfig({ ...base, BRAND_NAME: 'Nouveau Nom', WEBAUTHN_RP_NAME: 'Autre' }).webauthn.rpName,
    ).toBe('Autre');
    expect(() => loadConfig({ ...base, BRAND_NAME: '<script>' })).toThrow(/BRAND_NAME/);
    expect(() => loadConfig({ ...base, BRAND_NAME: 'x' })).toThrow(/BRAND_NAME/);
  });

  it('rejects an unsafe DATABASE_ROLE', () => {
    expect(() => loadConfig({ ...base, DATABASE_ROLE: 'app; drop table x' })).toThrow(
      /DATABASE_ROLE/,
    );
  });
});

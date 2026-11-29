import { describe, expect, it } from 'vitest';
import { LOCAL_DATABASE_URL, loadConfig } from './config.js';

describe('loadConfig', () => {
  it('defaults to development on port 3000 with the local database', () => {
    expect(loadConfig({})).toEqual({
      appEnv: 'development',
      port: 3000,
      databaseUrl: LOCAL_DATABASE_URL,
      databaseRole: 'aurelius_app',
    });
  });

  it('accepts a valid environment, port and database', () => {
    expect(
      loadConfig({ APP_ENV: 'production', PORT: '8080', DATABASE_URL: 'postgres://db/x' }),
    ).toMatchObject({ appEnv: 'production', port: 8080, databaseUrl: 'postgres://db/x' });
  });

  it.each(['staging', 'production'])('requires DATABASE_URL when APP_ENV=%s', (appEnv) => {
    expect(() => loadConfig({ APP_ENV: appEnv })).toThrow(/DATABASE_URL is required/);
  });

  it('rejects an unknown APP_ENV', () => {
    expect(() => loadConfig({ APP_ENV: 'prod' })).toThrow(/Invalid APP_ENV/);
  });

  it.each(['0', '70000', 'abc', '30.5'])('rejects invalid PORT %s', (port) => {
    expect(() => loadConfig({ PORT: port })).toThrow(/Invalid PORT/);
  });

  it('rejects an unsafe DATABASE_ROLE', () => {
    expect(() => loadConfig({ DATABASE_ROLE: 'app; drop table x' })).toThrow(/DATABASE_ROLE/);
  });
});

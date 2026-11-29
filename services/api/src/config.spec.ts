import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

describe('loadConfig', () => {
  it('defaults to development on port 3000', () => {
    expect(loadConfig({})).toEqual({ appEnv: 'development', port: 3000 });
  });

  it('accepts a valid environment and port', () => {
    expect(loadConfig({ APP_ENV: 'production', PORT: '8080' })).toEqual({
      appEnv: 'production',
      port: 8080,
    });
  });

  it('rejects an unknown APP_ENV', () => {
    expect(() => loadConfig({ APP_ENV: 'prod' })).toThrow(/Invalid APP_ENV/);
  });

  it.each(['0', '70000', 'abc', '30.5'])('rejects invalid PORT %s', (port) => {
    expect(() => loadConfig({ PORT: port })).toThrow(/Invalid PORT/);
  });
});

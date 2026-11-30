import type { ExpoConfig } from 'expo/config';

// Finding L-2: verified links come from APP_LINK_DOMAIN, and a production build needs them.
function load(env: Record<string, string>): ExpoConfig {
  const saved = { ...process.env };
  Object.assign(process.env, { APP_ENV: 'development', APP_LINK_DOMAIN: '' }, env);
  try {
    let config: ExpoConfig | undefined;
    jest.isolateModules(() => {
      config = (jest.requireActual('../app.config') as { default: ExpoConfig }).default;
    });
    return config!;
  } finally {
    process.env = saved;
  }
}

describe('app config: verified links (L-2)', () => {
  it('has no verified link without a domain outside production', () => {
    const config = load({});
    expect(config.ios?.associatedDomains).toBeUndefined();
    expect(config.android?.intentFilters).toBeUndefined();
  });

  it('declares universal links, passkey credentials and verified App Links for the domain', () => {
    const config = load({ APP_LINK_DOMAIN: 'app.aurelius.example' });
    expect(config.ios?.associatedDomains).toEqual([
      'applinks:app.aurelius.example',
      'webcredentials:app.aurelius.example',
    ]);
    const filter = config.android?.intentFilters?.[0];
    expect(filter?.autoVerify).toBe(true);
    expect(filter?.data).toEqual([
      expect.objectContaining({ scheme: 'https', host: 'app.aurelius.example' }),
    ]);
  });

  it('refuses a production build without a domain, and a malformed domain', () => {
    expect(() =>
      load({ APP_ENV: 'production', EXPO_PUBLIC_API_URL: 'https://api.aurelius.example' }),
    ).toThrow(/APP_LINK_DOMAIN is required/);
    expect(() => load({ APP_LINK_DOMAIN: 'https://app.aurelius.example/' })).toThrow(
      /bare host name/,
    );
  });
});

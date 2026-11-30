import type { ExpoConfig } from 'expo/config';

/**
 * The agent app (spec ch. 11; ADR-0008, ADR-0009). APP_ENV selects the environment at build time.
 * Only `production` builds may target the real API, and they refuse the SIMULATED passkey.
 */
const env = process.env as Record<string, string | undefined>;
const appEnv = env['APP_ENV'] ?? 'development';
const apiUrl =
  env['EXPO_PUBLIC_API_URL'] ?? (appEnv === 'production' ? '' : 'http://localhost:3000');
if (appEnv === 'production' && !apiUrl.startsWith('https://')) {
  throw new Error('EXPO_PUBLIC_API_URL must be an https URL when APP_ENV=production');
}

/**
 * Finding L-2: a custom scheme can be claimed by any other app. Verified links (iOS universal
 * links, Android App Links) open only this app, and the same domain carries the real passkeys
 * (webcredentials). The domain is still open (DEC-01), so it comes from APP_LINK_DOMAIN at build
 * time; a production build refuses to start without it. The domain must also publish
 * apple-app-site-association and assetlinks.json for this app.
 */
const linkDomain = env['APP_LINK_DOMAIN'] ?? '';
if (linkDomain && !/^(?=.{4,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/.test(linkDomain)) {
  throw new Error('APP_LINK_DOMAIN must be a bare host name, such as app.example.com');
}
if (appEnv === 'production' && !linkDomain) {
  throw new Error('APP_LINK_DOMAIN is required when APP_ENV=production (verified links, passkeys)');
}

const config: ExpoConfig = {
  name: 'AURELIUS PAY Agent',
  slug: 'aurelius-pay-agent',
  scheme: 'aurelius-agent',
  version: '0.0.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  ios: {
    ...(linkDomain
      ? { associatedDomains: [`applinks:${linkDomain}`, `webcredentials:${linkDomain}`] }
      : {}),
    bundleIdentifier: 'pay.aurelius.agent',
    supportsTablet: false,
  },
  // No cloud or adb backup of the app's data (tokens, simulated keys): MASVS-STORAGE.
  android: {
    package: 'pay.aurelius.agent',
    allowBackup: false,
    ...(linkDomain
      ? {
          intentFilters: [
            {
              action: 'VIEW',
              autoVerify: true,
              data: [{ scheme: 'https', host: linkDomain, pathPrefix: '/agent' }],
              category: ['BROWSABLE', 'DEFAULT'],
            },
          ],
        }
      : {}),
  },
  plugins: [
    'expo-router',
    'expo-secure-store',
    'expo-localization',
    ['expo-camera', { cameraPermission: "Scan the customer's withdrawal code." }],
  ],
  extra: { appEnv, apiUrl, linkDomain },
};

export default config;

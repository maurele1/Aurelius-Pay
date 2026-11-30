import type { ExpoConfig } from 'expo/config';

/**
 * APP_ENV selects the environment at build time. Only `production` builds may target the real
 * API, and they refuse the SIMULATED passkey (src/auth/passkey.ts).
 */
const env = process.env as Record<string, string | undefined>;
const appEnv = env['APP_ENV'] ?? 'development';
const apiUrl =
  env['EXPO_PUBLIC_API_URL'] ?? (appEnv === 'production' ? '' : 'http://localhost:3000');
if (appEnv === 'production' && !apiUrl.startsWith('https://')) {
  throw new Error('EXPO_PUBLIC_API_URL must be an https URL when APP_ENV=production');
}

const config: ExpoConfig = {
  name: 'AURELIUS PAY',
  slug: 'aurelius-pay-customer',
  scheme: 'aurelius',
  version: '0.0.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  ios: { bundleIdentifier: 'pay.aurelius.customer', supportsTablet: false },
  // No cloud or adb backup of the app's data (tokens, simulated keys): MASVS-STORAGE.
  android: { package: 'pay.aurelius.customer', allowBackup: false },
  plugins: [
    'expo-router',
    'expo-secure-store',
    'expo-localization',
    ['expo-camera', { cameraPermission: 'Scan an AURELIUS PAY QR code to pay.' }],
  ],
  extra: { appEnv, apiUrl },
};

export default config;

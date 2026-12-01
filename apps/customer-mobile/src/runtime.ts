import Constants from 'expo-constants';
import { getRandomBytes } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { Api } from './api/client';
import { SessionStore } from '@aurelius/ui/src/api/session-store';
import { NativePasskey } from '@aurelius/security/src/native-passkey';
import type { PasskeyProvider } from '@aurelius/security/src/passkey';
import { SimulatedPasskey } from '@aurelius/security/src/simulated-passkey';
import { unavailableRadio } from './lib/radio';
import type { Services, Settings } from './services';

// Tokens and keys stay on this phone: never restored to another device from a backup.
const ONLY_HERE = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const secure = {
  get: (k: string) => SecureStore.getItemAsync(k, ONLY_HERE),
  set: (k: string, v: string) => SecureStore.setItemAsync(k, v, ONLY_HERE),
  remove: (k: string) => SecureStore.deleteItemAsync(k, ONLY_HERE),
};

/** The real services of the app; tests build fakes instead (src/test). */
export function createServices(): Services {
  const extra = (Constants.expoConfig?.extra ?? {}) as { appEnv?: string; apiUrl?: string };
  const appEnv = extra.appEnv ?? 'development';
  const random = (n: number) => getRandomBytes(n);
  const passkey: PasskeyProvider =
    appEnv === 'production' ? new NativePasskey() : new SimulatedPasskey(appEnv, secure, random);
  const settings: Settings = {
    get: (k) => SecureStore.getItemAsync(`aurelius.setting.${k}`, ONLY_HERE),
    set: (k, v) => SecureStore.setItemAsync(`aurelius.setting.${k}`, v, ONLY_HERE),
  };
  return {
    api: new Api(extra.apiUrl ?? 'http://localhost:3000', new SessionStore(secure)),
    passkey,
    settings,
    random,
    appEnv,
    termsVersion: '2026-11-draft',
    // No native Bluetooth module yet (ADR-0021): Nearby offers QR, AP code and favorites.
    radio: unavailableRadio,
  };
}

import { SessionStore } from '@aurelius/ui/src/api/session-store';
import { NativePasskey } from '@aurelius/security/src/native-passkey';
import type { PasskeyProvider } from '@aurelius/security/src/passkey';
import { SIMULATED_AGENT_ORIGIN, SimulatedPasskey } from '@aurelius/security/src/simulated-passkey';
import Constants from 'expo-constants';
import { getRandomBytes } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { AgentApi } from './api/client';
import type { Services } from './services';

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
  // SIMULATION outside production: the API accepts this origin for AGENT sessions only.
  const passkey: PasskeyProvider =
    appEnv === 'production'
      ? new NativePasskey()
      : new SimulatedPasskey(appEnv, secure, random, SIMULATED_AGENT_ORIGIN);
  return {
    api: new AgentApi(extra.apiUrl ?? 'http://localhost:3000', new SessionStore(secure)),
    passkey,
    random,
    appEnv,
  };
}

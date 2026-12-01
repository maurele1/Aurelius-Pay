import { createContext, type ReactNode, useContext } from 'react';
import type { Api } from './api/client';
import type { PasskeyProvider } from '@aurelius/security/src/passkey';
import type { ProximityRadio } from './lib/radio';

export type SettingKey = 'language' | 'hide-balance' | 'registration-id';

/** Small non-secret preferences (language, hidden balance, signup in progress). */
export interface Settings {
  get(key: SettingKey): Promise<string | null>;
  set(key: SettingKey, value: string): Promise<void>;
}

/** Everything a screen needs from the outside world; tests pass fakes (src/test/render.tsx). */
export interface Services {
  api: Api;
  passkey: PasskeyProvider;
  settings: Settings;
  random: (n: number) => Uint8Array;
  appEnv: string;
  /** Terms version shown at signup (placeholder until legal provides real terms). */
  termsVersion: string;
  /** Bluetooth for Nearby (ADR-0021); `unavailableRadio` until a native module is plugged in. */
  radio: ProximityRadio;
}

const ServicesContext = createContext<Services | null>(null);

export function ServicesProvider({
  services,
  children,
}: {
  services: Services;
  children: ReactNode;
}) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}

export function useServices(): Services {
  const s = useContext(ServicesContext);
  if (!s) throw new Error('ServicesProvider missing');
  return s;
}

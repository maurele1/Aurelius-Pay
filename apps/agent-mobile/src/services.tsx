import type { PasskeyProvider } from '@aurelius/security/src/passkey';
import { createContext, type ReactNode, useContext } from 'react';
import type { AgentApi } from './api/client';

/** Everything a screen needs from the outside world; tests pass fakes (src/test/render.tsx). */
export interface Services {
  api: AgentApi;
  passkey: PasskeyProvider;
  random: (n: number) => Uint8Array;
  appEnv: string;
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

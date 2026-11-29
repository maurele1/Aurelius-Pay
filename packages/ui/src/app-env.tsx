import { createContext, type ReactNode, useContext } from 'react';

const AppEnvContext = createContext<string | null>(null);

/** The build's APP_ENV: every screen shows SIMULATION outside production (CLAUDE.md). */
export function AppEnvProvider({ appEnv, children }: { appEnv: string; children: ReactNode }) {
  return <AppEnvContext.Provider value={appEnv}>{children}</AppEnvContext.Provider>;
}

export function useAppEnv(): string {
  const env = useContext(AppEnvContext);
  if (env === null) throw new Error('AppEnvProvider missing');
  return env;
}

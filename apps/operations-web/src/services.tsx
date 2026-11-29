'use client';

import { useRouter } from 'next/navigation';
import { createContext, type ReactNode, useContext, useEffect } from 'react';
import { Api } from './api/client';
import { browserPasskey, type Passkey } from './auth/passkey';
import { I18nProvider, type Language } from './i18n';

export interface Services {
  api: Api;
  passkey: Passkey;
  appEnv: string;
}

const Ctx = createContext<Services | null>(null);

export function useServices(): Services {
  const s = useContext(Ctx);
  if (!s) throw new Error('ServicesProvider missing');
  return s;
}

function SessionWatcher({ api }: { api: Api }) {
  const router = useRouter();
  useEffect(() => api.onSessionEnd(() => router.replace('/')), [api, router]);
  return null;
}

let browserServices: Services | null = null;

/** One API client per browser tab; tests pass their own services. */
export function Providers({
  children,
  services,
  language = 'fr',
}: {
  children: ReactNode;
  services?: Services;
  language?: Language;
}) {
  const value =
    services ??
    (browserServices ??= {
      api: new Api(''),
      passkey: browserPasskey,
      appEnv: process.env['NEXT_PUBLIC_APP_ENV'] ?? 'development',
    });
  return (
    <Ctx.Provider value={value}>
      <I18nProvider initial={language}>
        {services ? null : <SessionWatcher api={value.api} />}
        {children}
      </I18nProvider>
    </Ctx.Provider>
  );
}

import { renderRouter } from 'expo-router/testing-library';
import { Slot } from 'expo-router';
import { randomBytes } from 'node:crypto';
import type { ComponentType } from 'react';
import { Api } from '../api/client';
import { SessionStore } from '@aurelius/ui/src/api/session-store';
import type { PasskeyProvider } from '@aurelius/security/src/passkey';
import { AppProviders } from '../app-providers';
import { type ProximityRadio, unavailableRadio } from '../lib/radio';
import { initI18n } from '../i18n';
import type { Services } from '../services';
import { FakeBackend } from './fake-backend';

export function memoryStorage() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string) => void m.set(k, v),
    remove: async (k: string) => void m.delete(k),
  };
}

/** A passkey that answers instantly with placeholder structures (the fake backend accepts them). */
export function fakePasskey(): PasskeyProvider & { gets: number } {
  const credential = {
    id: 'cred',
    rawId: 'cred',
    type: 'public-key' as const,
    clientExtensionResults: {},
    authenticatorAttachment: 'platform' as const,
  };
  return {
    simulated: true,
    gets: 0,
    async create() {
      return {
        ...credential,
        response: { clientDataJSON: 'x', attestationObject: 'y' },
      };
    },
    async get() {
      this.gets += 1;
      return {
        ...credential,
        response: { clientDataJSON: 'x', authenticatorData: 'y', signature: 'z' },
      };
    },
  };
}

export async function setup(
  routes: Record<string, ComponentType>,
  initialUrl: string,
  opts: {
    backend?: FakeBackend;
    signedIn?: boolean;
    language?: 'fr' | 'en';
    radio?: ProximityRadio;
  } = {},
) {
  const backend = opts.backend ?? new FakeBackend();
  const session = new SessionStore(memoryStorage());
  if (opts.signedIn !== false)
    await session.save({ access_token: 'access', refresh_token: 'refresh' });
  const passkey = fakePasskey();
  const settings = memoryStorage();
  const services: Services = {
    api: new Api('http://api.test', session, backend.fetch),
    passkey,
    settings,
    random: (n) => new Uint8Array(randomBytes(n)),
    appEnv: 'test',
    termsVersion: 'test-terms',
    radio: opts.radio ?? unavailableRadio,
  };
  const i18n = initI18n(opts.language ?? 'fr');
  function Layout() {
    return (
      <AppProviders services={services} i18n={i18n}>
        <Slot />
      </AppProviders>
    );
  }
  const result = await renderRouter({ _layout: Layout, ...routes }, { initialUrl });
  return { ...result, backend, services, passkey, i18n };
}

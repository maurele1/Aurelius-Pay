'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect } from 'react';
import { isAppError } from '../api/errors';
import { PasskeyCancelled } from '../auth/passkey';
import { useI18n } from '../i18n';
import { useServices } from '../services';
import { ACCOUNTING_TIME_ZONE } from '../time-zone';

/** Shown on every page outside production (CLAUDE.md: simulated partners are always flagged). */
export function SimulationBanner() {
  const { appEnv } = useServices();
  const { t } = useI18n();
  if (appEnv === 'production') return null;
  return (
    <div role="status" className="simulation" data-testid="simulation-banner">
      {t('app.simulation')}
    </div>
  );
}

export function Page({
  title,
  children,
  nav = false,
}: {
  title: string;
  children: ReactNode;
  /** Signed-in pages show the menu and the sign-out button. */
  nav?: boolean;
}) {
  const { t, lang, setLang } = useI18n();
  const { api } = useServices();
  const router = useRouter();
  return (
    <>
      <SimulationBanner />
      <header className="top">
        <strong>{t('app.name')}</strong>
        {nav ? (
          <nav className="menu">
            <Link href="/home">{t('nav.home')}</Link>
            <Link href="/search">{t('nav.search')}</Link>
            <Link href="/staff">{t('nav.staff')}</Link>
            <Link href="/requests">{t('nav.requests')}</Link>
            <Link href="/circuits">{t('nav.circuits')}</Link>
          </nav>
        ) : null}
        <span className="menu">
          <button
            type="button"
            className="link"
            onClick={() => setLang(lang === 'fr' ? 'en' : 'fr')}
          >
            {t('app.language')}
          </button>
          {nav ? (
            <button
              type="button"
              className="link"
              data-testid="logout"
              onClick={() => void api.logout().finally(() => router.replace('/'))}
            >
              {t('app.logout')}
            </button>
          ) : null}
        </span>
      </header>
      <main>
        <h1>{title}</h1>
        {children}
      </main>
    </>
  );
}

export function Notice({
  tone = 'info',
  children,
}: {
  tone?: 'info' | 'error';
  children: ReactNode;
}) {
  return (
    <p role={tone === 'error' ? 'alert' : 'status'} className={`notice ${tone}`}>
      {children}
    </p>
  );
}

export function Field({
  label,
  value,
  onChange,
  name,
  autoComplete = 'off',
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  name: string;
  autoComplete?: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <input
        name={name}
        value={value}
        autoComplete={autoComplete}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

/**
 * The error text for any failure; the reason (or else the code) picks the message, never the
 * server's text.
 */
export function useErrorText() {
  const { t } = useI18n();
  return (e: unknown) => {
    if (e instanceof PasskeyCancelled) return t('errors.PASSKEY_CANCELLED');
    const reason = isAppError(e) ? e.details['reason'] : undefined;
    if (typeof reason === 'string') {
      const text = t(`reasons.${reason}`);
      if (text !== `reasons.${reason}`) return text;
    }
    const code = isAppError(e) ? e.code : 'DEFAULT';
    const text = t(`errors.${code}`);
    return text === `errors.${code}` ? t('errors.DEFAULT') : text;
  };
}

/** A sensitive action refused for an old passkey check: confirm with the passkey, then retry. */
export function useStepUp() {
  const { api, passkey } = useServices();
  return async <T,>(action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (e) {
      if (!isAppError(e) || e.code !== 'ADDITIONAL_VERIFICATION_REQUIRED') throw e;
      const opts = await api.loginOptions();
      await api.login(opts.challenge_id, await passkey.get(opts.options));
      return action();
    }
  };
}

/** Tokens live in memory only: after a reload, the portal goes back to sign-in. */
export function useSignedIn(): boolean {
  const { api } = useServices();
  const router = useRouter();
  const signedIn = api.signedIn;
  useEffect(() => {
    if (!signedIn) router.replace('/');
  }, [signedIn, router]);
  return signedIn;
}

/** A short date and time in the portal's language, in the accounting time zone (ADR-0026). */
export function useDateText() {
  const { lang } = useI18n();
  return (iso: string) =>
    new Date(iso).toLocaleString(lang === 'fr' ? 'fr-CM' : 'en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: ACCOUNTING_TIME_ZONE,
    });
}

'use client';

import type { ReactNode } from 'react';
import { isAppError } from '../api/errors';
import { PasskeyCancelled } from '../auth/passkey';
import { useI18n } from '../i18n';
import { useServices } from '../services';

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

export function Page({ title, children }: { title: string; children: ReactNode }) {
  const { t, lang, setLang } = useI18n();
  return (
    <>
      <SimulationBanner />
      <header className="top">
        <strong>{t('app.name')}</strong>
        <button type="button" className="link" onClick={() => setLang(lang === 'fr' ? 'en' : 'fr')}>
          {t('app.language')}
        </button>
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

/** The error text for any failure; the code picks the message, never the server's text. */
export function useErrorText() {
  const { t } = useI18n();
  return (e: unknown) => {
    if (e instanceof PasskeyCancelled) return t('errors.PASSKEY_CANCELLED');
    // An emergency stop (ADR-0024) is not a missing permission of this person.
    if (isAppError(e) && e.details['reason'] === 'CIRCUIT_STOPPED')
      return t('errors.CIRCUIT_STOPPED');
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

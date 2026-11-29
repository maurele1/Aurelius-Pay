'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useI18n } from '../src/i18n';
import { useServices } from '../src/services';
import { Notice, Page, useErrorText } from '../src/ui/components';

/** Sign-in with this computer's own passkey (opens a BUSINESS session). */
export default function LoginPage() {
  const { t } = useI18n();
  const { api, passkey } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const signIn = async () => {
    setBusy(true);
    setError(null);
    try {
      const opts = await api.loginOptions();
      await api.login(opts.challenge_id, await passkey.get(opts.options));
      router.push('/organizations');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page title={t('login.title')}>
      <p>{t('login.body')}</p>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <button type="button" onClick={() => void signIn()} disabled={busy} data-testid="login">
        {t('login.passkey')}
      </button>
      <p>
        {t('login.firstTime')} <Link href="/link">{t('login.link')}</Link>
      </p>
    </Page>
  );
}

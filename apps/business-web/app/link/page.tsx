'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { isAppError } from '../../src/api/errors';
import { useI18n } from '../../src/i18n';
import { useServices } from '../../src/services';
import { Field, Notice, Page, useErrorText } from '../../src/ui/components';

/**
 * Device link (ADR-0005): the code shown by the customer app lets this computer create its own
 * passkey. The phone's passkey and PIN never come here.
 */
export default function LinkPage() {
  const { t } = useI18n();
  const { api, passkey } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const { link_token } = await api.redeemLink(code);
      const opts = await api.registrationOptions(link_token);
      await api.registerLinkedPasskey(
        link_token,
        opts.challenge_id,
        await passkey.create(opts.options),
      );
      router.push('/organizations');
    } catch (e) {
      setError(
        isAppError(e) && e.code === 'AUTHENTICATION_REQUIRED' ? t('link.invalid') : errorText(e),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page title={t('link.title')}>
      <p>{t('link.body')}</p>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label={t('link.code')} name="code" value={code} onChange={setCode} />
        <button type="submit" disabled={busy || code.replace(/[\s-]/g, '').length < 10}>
          {t('link.submit')}
        </button>
      </form>
    </Page>
  );
}

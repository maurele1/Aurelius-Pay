import { PasskeyCancelled } from '@aurelius/security/src/passkey';
import { isAppError } from '@aurelius/ui/src/api/errors';
import { Body, Button, Field, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BRAND_NAME } from '../src/brand';
import { useServices } from '../src/services';

/**
 * Device link (ADR-0008): the code shown by the customer app lets this phone create its own
 * passkey, which opens AGENT sessions only. The code is valid 5 minutes and works once.
 */
export default function Link() {
  const { t } = useTranslation();
  const { api, passkey } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const link = async () => {
    setBusy(true);
    setError(null);
    try {
      const redeemed = await api.redeemLink(code.trim());
      if (redeemed.audience !== 'AGENT') {
        setError(t('link.wrongApp'));
        return;
      }
      const opts = await api.registrationOptions(redeemed.link_token);
      const credential = await passkey.create(opts.options);
      await api.registerPasskey(
        redeemed.link_token,
        opts.challenge_id,
        credential,
        `${BRAND_NAME} Agent`,
      );
      router.replace('/');
    } catch (e) {
      if (e instanceof PasskeyCancelled) setError(t('passkey.cancelled'));
      else if (isAppError(e) && (e.code === 'NOT_FOUND' || e.code === 'VALIDATION_FAILED'))
        setError(t('link.invalid'));
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('link.title')}>
      <Body>{t('link.body')}</Body>
      {passkey.simulated ? <Notice>{t('passkey.simulated')}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Field
        label={t('link.code')}
        value={code}
        onChangeText={setCode}
        autoCapitalize="characters"
        autoComplete="off"
        testID="link-code"
      />
      <Button
        label={t('link.action')}
        onPress={() => void link()}
        disabled={busy || code.trim().length < 10}
        testID="link-submit"
      />
    </Screen>
  );
}

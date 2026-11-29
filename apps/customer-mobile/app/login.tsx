import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PasskeyCancelled } from '@aurelius/security/src/passkey';
import { useServices } from '../src/services';
import { Body, Button, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

/** Passkey login (spec ch. 6). No SMS, no password; the server verifies the challenge. */
export default function Login() {
  const { t } = useTranslation();
  const { api, passkey } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const login = async () => {
    setBusy(true);
    setError(null);
    try {
      const opts = await api.loginOptions();
      await api.login(opts.challenge_id, await passkey.get(opts.options));
      router.replace('/');
    } catch (e) {
      setError(e instanceof PasskeyCancelled ? t('passkey.cancelled') : errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('login.title')}>
      <Body>{t('login.body')}</Body>
      {passkey.simulated ? <Notice>{t('passkey.simulated')}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button
        label={t('login.action')}
        onPress={() => void login()}
        disabled={busy}
        testID="login"
      />
      <Button
        label={t('login.lostPhone')}
        onPress={() => router.push('/recovery')}
        variant="secondary"
      />
    </Screen>
  );
}

import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isValidAccountNumber, normalizeAccountNumber } from '@aurelius/ui/src/account-number';
import { PasskeyCancelled } from '@aurelius/security/src/passkey';
import { useServices } from '../src/services';
import { Button, Field, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

/** Lost phone (spec ch. 6): account number + backup code, then a new passkey on this phone. */
export default function Recovery() {
  const { t } = useTranslation();
  const { api, passkey } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [number, setNumber] = useState('');
  const [code, setCode] = useState('');
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const recover = async () => {
    const acct = normalizeAccountNumber(number);
    if (!isValidAccountNumber(acct)) {
      setMessage({ text: t('send.invalidNumber'), error: true });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const res = await api.startRecovery(acct, code.trim().toUpperCase());
      setCode('');
      if (res.status !== 'APPROVED' || !res.recovery_token) {
        setMessage({ text: t('recovery.review'), error: false });
        return;
      }
      const opts = await api.registrationOptions(res.recovery_token);
      await api.registerPasskey(
        res.recovery_token,
        opts.challenge_id,
        await passkey.create(opts.options),
      );
      router.replace({ pathname: '/signup/pin', params: { mode: 'recovery' } });
    } catch (e) {
      setMessage({
        text: e instanceof PasskeyCancelled ? t('passkey.cancelled') : errorText(e),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('recovery.title')}>
      <Field
        label={t('recovery.accountNumber')}
        value={number}
        onChangeText={setNumber}
        autoCapitalize="characters"
      />
      <Field
        label={t('recovery.backupCode')}
        value={code}
        onChangeText={setCode}
        autoCapitalize="characters"
        secureTextEntry
      />
      {message ? <Notice tone={message.error ? 'error' : 'info'}>{message.text}</Notice> : null}
      <Button
        label={t('recovery.action')}
        onPress={() => void recover()}
        disabled={busy || !number || !code}
      />
    </Screen>
  );
}

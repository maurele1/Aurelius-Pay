import { useLocalSearchParams, useRouter } from 'expo-router';
import { usePreventScreenCapture } from 'expo-screen-capture';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServices } from '../../src/services';
import { Body, Notice, Screen } from '@aurelius/ui/src/components';
import { PinPad } from '@aurelius/ui/src/pin-pad';
import { useErrorText } from '@aurelius/ui/src/state';

/**
 * Create then confirm the payment PIN (spec ch. 5 step 5). Nothing is prefilled. The first entry
 * is kept in a ref only until the confirmation, then both are sent once and dropped.
 */
export default function CreatePin() {
  usePreventScreenCapture();
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const { mode } = useLocalSearchParams<{ mode?: string }>();
  const errorText = useErrorText();
  const first = useRef<string | null>(null);
  const [stage, setStage] = useState<'create' | 'confirm'>('create');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const onComplete = async (pin: string) => {
    setError(null);
    if (stage === 'create') {
      first.current = pin;
      setStage('confirm');
      return;
    }
    const initial = first.current;
    first.current = null;
    setStage('create');
    if (initial !== pin) {
      setError(t('pin.mismatch'));
      return;
    }
    setBusy(true);
    try {
      await api.createPin(initial, pin);
      router.replace(mode === 'recovery' ? '/home' : '/signup/backup-codes');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t(stage === 'create' ? 'pin.createTitle' : 'pin.confirmTitle')}>
      {mode === 'recovery' ? <Notice>{t('recovery.newPin')}</Notice> : null}
      <Body muted>{t('pin.createBody')}</Body>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <PinPad onComplete={(p) => void onComplete(p)} disabled={busy} />
    </Screen>
  );
}

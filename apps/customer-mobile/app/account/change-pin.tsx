import { usePreventScreenCapture } from 'expo-screen-capture';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isAppError } from '@aurelius/ui/src/api/errors';
import { PasskeyCancelled } from '@aurelius/security/src/passkey';
import { useServices } from '../../src/services';
import { Button, Notice, Screen } from '@aurelius/ui/src/components';
import { PinPad } from '@aurelius/ui/src/pin-pad';
import { useErrorText } from '@aurelius/ui/src/state';

type Stage = 'current' | 'new' | 'confirm';

/** Change PIN (spec ch. 6): current PIN + new PIN twice, with a recent passkey check. */
export default function ChangePin() {
  usePreventScreenCapture();
  const { t } = useTranslation();
  const { api, passkey } = useServices();
  const errorText = useErrorText();
  const entries = useRef<{ current?: string; next?: string }>({});
  const [stage, setStage] = useState<Stage>('current');
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [needPasskey, setNeedPasskey] = useState(false);
  const [busy, setBusy] = useState(false);

  const onComplete = async (pin: string) => {
    setMessage(null);
    if (stage === 'current') {
      entries.current.current = pin;
      setStage('new');
      return;
    }
    if (stage === 'new') {
      entries.current.next = pin;
      setStage('confirm');
      return;
    }
    const { current, next } = entries.current;
    entries.current = {};
    setStage('current');
    if (next !== pin) {
      setMessage({ text: t('pin.mismatch'), error: true });
      return;
    }
    setBusy(true);
    try {
      await api.changePin(current!, next, pin);
      setMessage({ text: t('pin.changed'), error: false });
    } catch (e) {
      if (isAppError(e) && e.code === 'ADDITIONAL_VERIFICATION_REQUIRED') setNeedPasskey(true);
      setMessage({ text: errorText(e), error: true });
    } finally {
      setBusy(false);
    }
  };

  const confirmPasskey = async () => {
    setBusy(true);
    try {
      const opts = await api.loginOptions();
      await api.login(opts.challenge_id, await passkey.get(opts.options));
      setNeedPasskey(false);
      setMessage(null);
    } catch (e) {
      setMessage({
        text: e instanceof PasskeyCancelled ? t('passkey.cancelled') : errorText(e),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };

  const title =
    stage === 'current'
      ? 'pin.currentTitle'
      : stage === 'new'
        ? 'pin.newTitle'
        : 'pin.confirmTitle';
  return (
    <Screen title={t(title)}>
      {message ? <Notice tone={message.error ? 'error' : 'info'}>{message.text}</Notice> : null}
      {needPasskey ? (
        <Button
          label={t('send.stepUpAction')}
          onPress={() => void confirmPasskey()}
          disabled={busy}
        />
      ) : (
        <PinPad onComplete={(p) => void onComplete(p)} disabled={busy} />
      )}
    </Screen>
  );
}

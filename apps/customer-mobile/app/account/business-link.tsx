import { usePreventScreenCapture } from 'expo-screen-capture';
import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isAppError } from '@aurelius/ui/src/api/errors';
import { PasskeyCancelled } from '@aurelius/security/src/passkey';
import { useServices } from '../../src/services';
import { Body, Button, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

/**
 * Device link (ADR-0005): a one-time code that lets a computer create its own passkey for the
 * Business portal. Needs a recent passkey check on this phone; the code is valid 5 minutes.
 */
export default function BusinessLink() {
  usePreventScreenCapture();
  const { t, i18n } = useTranslation();
  // The same one-time code links the Business portal (a computer) or the agent app (a phone).
  const agent = useLocalSearchParams<{ audience?: string }>().audience === 'AGENT';
  const copy = agent ? 'agentLink' : 'businessLink';
  const { api, passkey } = useServices();
  const errorText = useErrorText();
  const [link, setLink] = useState<{ code: string; expires_at: string } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [needPasskey, setNeedPasskey] = useState(false);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true);
    setMessage(null);
    try {
      setLink(await api.createDeviceLink(agent ? 'AGENT' : 'BUSINESS'));
    } catch (e) {
      if (isAppError(e) && e.code === 'ADDITIONAL_VERIFICATION_REQUIRED') setNeedPasskey(true);
      setMessage(errorText(e));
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
      setBusy(false);
      await create();
    } catch (e) {
      setMessage(e instanceof PasskeyCancelled ? t('passkey.cancelled') : errorText(e));
      setBusy(false);
    }
  };

  const time = (iso: string) =>
    new Date(iso).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });

  return (
    <Screen title={t(`${copy}.title`)}>
      <Body>{t(`${copy}.body`)}</Body>
      {message ? <Notice tone="error">{message}</Notice> : null}
      {link ? (
        <>
          <Heading>{t('businessLink.code')}</Heading>
          <Heading testID="link-code">{link.code}</Heading>
          <Body>{t('businessLink.expires', { time: time(link.expires_at) })}</Body>
        </>
      ) : null}
      {needPasskey ? (
        <Button
          label={t('send.stepUpAction')}
          onPress={() => void confirmPasskey()}
          disabled={busy}
          testID="link-passkey"
        />
      ) : (
        <Button
          label={t(link ? 'businessLink.again' : 'businessLink.create')}
          onPress={() => void create()}
          disabled={busy}
          testID="link-create"
        />
      )}
    </Screen>
  );
}

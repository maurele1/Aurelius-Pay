import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { isAppError } from '@aurelius/ui/src/api/errors';
import { PasskeyCancelled } from '@aurelius/security/src/passkey';
import { useServices } from '../../src/services';
import { useAccount } from '../../src/state/account';
import { Body, Button, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { PinPad } from '@aurelius/ui/src/pin-pad';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';

/**
 * Close my account (spec ch. 5, 21; ADR-0016). The account must be empty with nothing open; the
 * request needs the PIN and a recent passkey check. Support then closes it; until then the
 * customer can withdraw the request.
 */
export default function CloseAccount() {
  const { t } = useTranslation();
  const { api, passkey } = useServices();
  const errorText = useErrorText();
  const account = useAccount();
  const accountId = account.data?.id;
  const state = useResource(
    async () => (accountId ? api.closure(accountId) : undefined),
    [api, accountId],
    (s) => !s,
  );
  const [pinOpen, setPinOpen] = useState(false);
  const [needPasskey, setNeedPasskey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const run = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      setMessage({ text: t(done), error: false });
      setPinOpen(false);
      state.reload();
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

  return (
    <Screen title={t('closure.title')}>
      {message ? <Notice tone={message.error ? 'error' : 'info'}>{message.text}</Notice> : null}
      <StateView resource={state}>
        {(s) => {
          const pending = s!.request?.status === 'REQUESTED';
          if (pending) {
            return (
              <View style={{ gap: 12 }} testID="closure-pending">
                <Heading>{t('closure.pendingTitle')}</Heading>
                <Body>{t('closure.pendingBody')}</Body>
                {needPasskey ? (
                  <Button
                    label={t('send.stepUpAction')}
                    onPress={() => void confirmPasskey()}
                    disabled={busy}
                  />
                ) : (
                  <Button
                    label={t('closure.cancel')}
                    variant="secondary"
                    disabled={busy}
                    testID="closure-cancel"
                    onPress={() =>
                      void run(() => api.cancelClosure(accountId!), 'closure.cancelled')
                    }
                  />
                )}
              </View>
            );
          }
          return (
            <View style={{ gap: 12 }}>
              {s!.request?.status === 'REJECTED' ? (
                <Notice tone="info">{t('closure.rejected')}</Notice>
              ) : null}
              <Body>{t('closure.body')}</Body>
              {s!.blockers.length > 0 ? (
                <View style={{ gap: 8 }} testID="closure-blockers">
                  <Heading>{t('closure.blockedTitle')}</Heading>
                  {s!.blockers.map((b) => (
                    <Body key={b}>{t(`closure.blockers.${b}`)}</Body>
                  ))}
                </View>
              ) : needPasskey ? (
                <Button
                  label={t('send.stepUpAction')}
                  onPress={() => void confirmPasskey()}
                  disabled={busy}
                />
              ) : pinOpen ? (
                <>
                  <Heading>{t('closure.pinTitle')}</Heading>
                  <PinPad
                    disabled={busy}
                    onComplete={(pin) =>
                      void run(() => api.requestClosure(accountId!, pin), 'closure.requested')
                    }
                  />
                </>
              ) : (
                <Button
                  label={t('closure.request')}
                  variant="danger"
                  testID="closure-request"
                  onPress={() => setPinOpen(true)}
                />
              )}
            </View>
          );
        }}
      </StateView>
    </Screen>
  );
}

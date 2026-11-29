import { useRouter } from 'expo-router';
import { usePreventScreenCapture } from 'expo-screen-capture';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isAppError } from '@aurelius/ui/src/api/errors';
import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { PasskeyCancelled } from '@aurelius/security/src/passkey';
import { useServices } from '../../src/services';
import { useSendFlow } from '../../src/state/send-flow';
import { Body, Button, Notice, Screen } from '@aurelius/ui/src/components';
import { PinPad } from '@aurelius/ui/src/pin-pad';
import { useErrorText } from '@aurelius/ui/src/state';

/**
 * PIN + passkey for this one payment (spec ch. 6, 7). The PIN goes once to verify-transaction
 * and is not kept; the passkey then signs the challenge bound to this order and quote. Login
 * biometrics never replace the PIN: both proofs are needed every time.
 */
export default function PaymentPin() {
  usePreventScreenCapture();
  const { t } = useTranslation();
  const { api, passkey, random } = useServices();
  const router = useRouter();
  const flow = useSendFlow();
  const errorText = useErrorText();
  const order = flow.get().order;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(false);

  if (!order) {
    return (
      <Screen title={t('pin.enterTitle')}>
        <Button label={t('common.back')} onPress={() => router.replace('/send')} />
      </Screen>
    );
  }

  const pay = async (pin: string) => {
    setBusy(true);
    setError(null);
    let sent = false;
    try {
      const proof = await api.verifyTransactionPin(order.order_id, pin);
      const assertion = await passkey.get(proof.options);
      sent = true;
      // A new proof is a new request: each attempt gets its own key.
      const result = await api.authorize(
        order.order_id,
        {
          quote_hash: proof.quote_hash,
          challenge_id: proof.challenge_id,
          pin_verification_token: proof.pin_verification_token,
          device_assertion: assertion,
        },
        newIdempotencyKey(random),
      );
      flow.update({ order: result });
      router.replace('/send/status');
    } catch (e) {
      if (isAppError(e) && e.offline && sent) {
        // No answer to the authorization: the outcome is unknown, never shown as failed.
        router.replace({ pathname: '/send/status', params: { unknown: '1' } });
        return;
      }
      if (isAppError(e) && e.code === 'ADDITIONAL_VERIFICATION_REQUIRED') {
        setStepUp(true);
      } else if (isAppError(e) && (e.code === 'QUOTE_EXPIRED' || e.code === 'QUOTE_CHANGED')) {
        setError(errorText(e));
        const contribution = flow.get().contribution;
        if (contribution) {
          // A contribution's quote is asked again from the group's calendar, never retyped.
          router.replace({
            pathname: '/groups/[id]/schedule',
            params: { id: contribution.group_id },
          });
        } else {
          router.replace('/send/amount');
        }
      } else if (
        isAppError(e) &&
        [
          'INSUFFICIENT_FUNDS',
          'LIMIT_EXCEEDED',
          'ACCOUNT_RESTRICTED',
          'BENEFICIARY_UNAVAILABLE',
          'CONFLICT',
        ].includes(e.code)
      ) {
        const reason = e.details['reason'];
        router.replace({
          pathname: '/send/status',
          params: { refused: e.code, ...(typeof reason === 'string' ? { reason } : {}) },
        });
      } else {
        setError(e instanceof PasskeyCancelled ? t('passkey.cancelled') : errorText(e));
      }
    } finally {
      setBusy(false);
    }
  };

  const freshLogin = async () => {
    setBusy(true);
    setError(null);
    try {
      const opts = await api.loginOptions();
      await api.login(opts.challenge_id, await passkey.get(opts.options));
      setStepUp(false);
    } catch (e) {
      setError(e instanceof PasskeyCancelled ? t('passkey.cancelled') : errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('pin.enterTitle')}>
      <Body muted>{t('pin.enterBody')}</Body>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {busy ? <Notice>{t('send.signing')}</Notice> : null}
      {stepUp ? (
        <>
          <Notice>{t('send.stepUp')}</Notice>
          <Button
            label={t('send.stepUpAction')}
            onPress={() => void freshLogin()}
            disabled={busy}
            testID="step-up"
          />
        </>
      ) : (
        <PinPad onComplete={(p) => void pay(p)} disabled={busy} />
      )}
    </Screen>
  );
}

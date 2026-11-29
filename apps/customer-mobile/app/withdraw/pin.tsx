import { PasskeyCancelled } from '@aurelius/security/src/passkey';
import { isAppError } from '@aurelius/ui/src/api/errors';
import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { Body, Button, Notice, Screen } from '@aurelius/ui/src/components';
import { PinPad } from '@aurelius/ui/src/pin-pad';
import { useErrorText } from '@aurelius/ui/src/state';
import { useRouter } from 'expo-router';
import { usePreventScreenCapture } from 'expo-screen-capture';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { WithdrawalRequest } from '../../src/api/client';
import { useServices } from '../../src/services';
import { useWithdrawFlow } from '../../src/state/withdraw-flow';

/**
 * Withdrawal, step 4 (ADR-0009): the customer's own PIN, then this phone's passkey. Only the
 * customer app can confirm a withdrawal; the PIN is never given to an agent. A lost answer is
 * resent as is with the same key, so the funds are never reserved twice.
 */
export default function WithdrawPin() {
  usePreventScreenCapture();
  const { t } = useTranslation();
  const { api, passkey, random } = useServices();
  const router = useRouter();
  const flow = useWithdrawFlow();
  const errorText = useErrorText();
  const quote = flow.get().quote;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(false);
  const [unknown, setUnknown] = useState(Boolean(flow.get().sent));

  if (!quote) {
    return (
      <Screen title={t('pin.enterTitle')}>
        <Button label={t('common.back')} onPress={() => router.replace('/withdraw')} />
      </Screen>
    );
  }

  const send = async (body: WithdrawalRequest, key: string) => {
    flow.update({ sent: body, keys: { reserve: key } });
    try {
      const reserved = await api.reserveWithdrawal(body, key);
      flow.update({ reserved, sent: undefined, quote: undefined, keys: { reserve: undefined } });
      router.replace({ pathname: '/withdraw/[id]', params: { id: reserved.cash_operation_id } });
    } catch (e) {
      if (isAppError(e) && e.offline) {
        setUnknown(true);
        return;
      }
      flow.update({ sent: undefined, keys: { reserve: undefined } });
      setUnknown(false);
      if (isAppError(e) && e.code === 'ADDITIONAL_VERIFICATION_REQUIRED') {
        setStepUp(true);
      } else if (isAppError(e) && (e.code === 'QUOTE_EXPIRED' || e.code === 'QUOTE_CHANGED')) {
        router.replace('/withdraw/amount');
      } else {
        setError(errorText(e));
      }
    }
  };

  const confirm = async (pin: string) => {
    setBusy(true);
    setError(null);
    try {
      const proof = await api.verifyWithdrawalPin(quote.cash_withdrawal_quote_id, pin);
      const assertion = await passkey.get(proof.options);
      await send(
        {
          cash_withdrawal_quote_id: proof.cash_withdrawal_quote_id,
          quote_hash: proof.quote_hash,
          challenge_id: proof.challenge_id,
          pin_verification_token: proof.pin_verification_token,
          device_assertion: assertion,
        },
        newIdempotencyKey(random),
      );
    } catch (e) {
      setError(e instanceof PasskeyCancelled ? t('passkey.cancelled') : errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const resend = async () => {
    const { sent, keys } = flow.get();
    if (!sent || !keys.reserve) return;
    setBusy(true);
    setError(null);
    try {
      await send(sent, keys.reserve);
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
      <Body muted>{t('withdraw.pinBody')}</Body>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {unknown ? (
        <>
          <Notice>{t('withdraw.unknown')}</Notice>
          <Button
            label={t('status.checkAgain')}
            onPress={() => void resend()}
            disabled={busy}
            testID="withdraw-resend"
          />
        </>
      ) : stepUp ? (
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
        <PinPad onComplete={(p) => void confirm(p)} disabled={busy} />
      )}
    </Screen>
  );
}

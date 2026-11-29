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
import type { DepositRequest } from '../../src/api/client';
import { useServices } from '../../src/services';
import { useCashFlow } from '../../src/state/cash-flow';

/**
 * Deposit, step 3 (ADR-0008): the OPERATOR's PIN, then this phone's passkey over a challenge bound
 * to the quote. The PIN goes once to the server and is not kept. When the answer is lost, the
 * same request is sent again with the same key, so the customer is never credited twice (TC-C08).
 */
export default function DepositPin() {
  usePreventScreenCapture();
  const { t } = useTranslation();
  const { api, passkey, random } = useServices();
  const router = useRouter();
  const flow = useCashFlow();
  const errorText = useErrorText();
  const quote = flow.get().quote;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unknown, setUnknown] = useState(Boolean(flow.get().sent));

  if (!quote) {
    return (
      <Screen title={t('deposit.pinTitle')}>
        <Button label={t('common.back')} onPress={() => router.replace('/deposit')} />
      </Screen>
    );
  }

  const send = async (body: DepositRequest, key: string) => {
    flow.update({ sent: body, keys: { deposit: key } });
    try {
      const done = await api.deposit(body, key);
      flow.reset({ tillId: flow.get().tillId });
      router.replace({ pathname: '/operation/[id]', params: { id: done.cash_operation_id } });
    } catch (e) {
      if (isAppError(e) && e.offline) {
        setUnknown(true);
        return;
      }
      flow.update({ sent: undefined, keys: { deposit: undefined } });
      setUnknown(false);
      if (isAppError(e) && (e.code === 'QUOTE_EXPIRED' || e.code === 'QUOTE_CHANGED')) {
        flow.update({ quote: undefined });
        router.replace('/deposit');
        return;
      }
      setError(errorText(e));
    }
  };

  const confirm = async (pin: string) => {
    setBusy(true);
    setError(null);
    try {
      const proof = await api.verifyDepositPin(quote.cash_deposit_quote_id, pin);
      const assertion = await passkey.get(proof.options);
      await send(
        {
          cash_deposit_quote_id: proof.cash_deposit_quote_id,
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
    if (!sent || !keys.deposit) return;
    setBusy(true);
    setError(null);
    try {
      await send(sent, keys.deposit);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('deposit.pinTitle')}>
      <Body muted>{t('deposit.pinBody')}</Body>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {unknown ? (
        <>
          <Notice>{t('deposit.unknown')}</Notice>
          <Button
            label={t('deposit.checkAgain')}
            onPress={() => void resend()}
            disabled={busy}
            testID="deposit-resend"
          />
        </>
      ) : (
        <PinPad onComplete={(p) => void confirm(p)} disabled={busy} />
      )}
    </Screen>
  );
}

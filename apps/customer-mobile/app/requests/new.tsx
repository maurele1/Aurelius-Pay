import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { isValidAccountNumber, normalizeAccountNumber } from '@aurelius/ui/src/account-number';
import { parseAmountInput } from '@aurelius/ui/src/money';
import type { ApCard } from '../../src/api/client';
import { useServices } from '../../src/services';
import { Body, Button, Field, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';

/**
 * New payment request (ADR-0019): whom to ask (their AP code), how much, why. The account to
 * credit is one the server lists on my AP card. Asking never debits anyone.
 */
export default function NewRequest() {
  const { t } = useTranslation();
  const { api } = useServices();
  const { accountId } = useLocalSearchParams<{ accountId?: string }>();
  const card = useResource(() => api.apCard(), [api]);
  return (
    <Screen title={t('requests.new')}>
      <StateView resource={card}>{(c) => <Form card={c} accountId={accountId} />}</StateView>
    </Screen>
  );
}

function Form({ card, accountId }: { card: ApCard; accountId: string | undefined }) {
  const { t } = useTranslation();
  const { api, random } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const account =
    card.receive_accounts.find((a) => a.account_id === accountId && a.can_receive) ??
    card.receive_accounts.find((a) => a.can_receive);
  const [payer, setPayer] = useState('');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Same form → same key, so a retry after a lost answer does not create a second request.
  const key = useRef<{ body: string; key: string } | null>(null);

  if (!card.channels.payment_requests || !account) {
    return <Notice>{t('requests.unavailable')}</Notice>;
  }

  const submit = async () => {
    const number = normalizeAccountNumber(payer);
    if (!isValidAccountNumber(number)) {
      setError(t('send.invalidNumber'));
      return;
    }
    const amountMinor = parseAmountInput(amount, account.currency);
    if (!amountMinor) {
      setError(t('send.invalidAmount'));
      return;
    }
    const body = JSON.stringify([number, amountMinor, reason.trim(), account.account_id]);
    if (key.current?.body !== body) key.current = { body, key: newIdempotencyKey(random) };
    setBusy(true);
    setError(null);
    try {
      const created = await api.createPaymentRequest(
        {
          payerAccountNumber: number,
          payeeAccountId: account.account_id,
          amountMinor,
          currency: account.currency,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        },
        key.current.key,
      );
      router.replace({ pathname: '/requests/[id]', params: { id: created.request_id } });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Body>
        {t('requests.creditTo', {
          name:
            account.kind === 'PERSONAL'
              ? t('card.personal')
              : t('card.business', { name: account.display_name }),
        })}
      </Body>
      <Field
        label={t('requests.payerCode')}
        placeholder={t('send.numberPlaceholder')}
        value={payer}
        onChangeText={setPayer}
        autoCapitalize="characters"
        testID="request-payer"
      />
      <Field
        label={`${t('requests.amount')} (${account.currency})`}
        value={amount}
        onChangeText={setAmount}
        keyboardType="number-pad"
        testID="request-amount"
      />
      <Field
        label={t('requests.reasonOptional')}
        value={reason}
        onChangeText={setReason}
        maxLength={80}
        testID="request-reason"
      />
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Body muted>{t('requests.newNotice')}</Body>
      <Button
        label={t('requests.send')}
        onPress={() => void submit()}
        disabled={busy || !payer.trim() || !amount.trim()}
        testID="request-send"
      />
    </>
  );
}

import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { parseAmountInput } from '@aurelius/ui/src/money';
import { useServices } from '../../src/services';
import { useAccount } from '../../src/state/account';
import { useSendFlow } from '../../src/state/send-flow';
import { Body, Button, Field, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText } from '@aurelius/ui/src/state';

/** Amount, then the server's quote (fees and taxes are never computed on the phone). */
export default function Amount() {
  const { t } = useTranslation();
  const { api, random } = useServices();
  const router = useRouter();
  const flow = useSendFlow();
  const account = useAccount();
  const errorText = useErrorText();
  const lookup = flow.get().lookup;
  // Paying a bill or a request: the amount is what remains, editable only if partial is allowed.
  const invoice = flow.get().invoice;
  const request = flow.get().request;
  const proximity = flow.get().proximity;
  const fixed =
    request !== undefined ||
    (proximity?.amount_minor ?? null) !== null ||
    (invoice !== undefined && !invoice.allow_partial);
  const [text, setText] = useState(flow.get().amountMinor ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!lookup) {
    return (
      <Screen title={t('send.amount')}>
        <Button label={t('common.back')} onPress={() => router.replace('/send')} />
      </Screen>
    );
  }

  const getQuote = async (payerAccountId: string) => {
    const amountMinor = parseAmountInput(text, lookup.currency);
    if (!amountMinor) {
      setError(t('send.invalidAmount'));
      return;
    }
    // Same amount → same key, so a retry after a lost answer does not create a second quote.
    const current = flow.get();
    const key =
      current.amountMinor === amountMinor && current.keys.quote
        ? current.keys.quote
        : newIdempotencyKey(random);
    flow.update({ amountMinor, keys: { quote: key } });
    setBusy(true);
    setError(null);
    try {
      const quote = await api.quote(
        {
          payerAccountId,
          lookupId: lookup.beneficiary_lookup_id,
          amountMinor,
          currency: lookup.currency,
        },
        key,
      );
      flow.update({ quote, keys: { quote: undefined, order: newIdempotencyKey(random) } });
      router.push('/send/review');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('send.amount')}>
      <Heading>{invoice ? t('pay.issuer') : t('send.recipient')}</Heading>
      <Body>{`${lookup.display_name} · ${lookup.account_number_masked}`}</Body>
      {request ? (
        <Body muted>
          {request.reason
            ? t('requests.reasonLine', { reason: request.reason })
            : t('requests.fixedAmount')}
        </Body>
      ) : proximity ? (
        <Body muted>
          {proximity.amount_minor ? t('nearby.fixedAmount') : t('nearby.checkName')}
        </Body>
      ) : invoice ? (
        <Body muted>{`${t('pay.referenceLabel')} : ${invoice.reference}`}</Body>
      ) : (
        <Body muted>{t('send.checkName')}</Body>
      )}
      <StateView resource={account}>
        {(a) => (
          <>
            <Field
              label={`${t('send.amount')} (${lookup.currency})`}
              placeholder={t('send.amountPlaceholder')}
              value={text}
              onChangeText={setText}
              keyboardType="number-pad"
              editable={!fixed}
              testID="amount"
            />
            {invoice ? (
              <Body muted>
                {invoice.allow_partial ? t('pay.partialAllowed') : t('pay.partialNotAllowed')}
              </Body>
            ) : null}
            {error ? <Notice tone="error">{error}</Notice> : null}
            <Button
              label={t('send.getQuote')}
              onPress={() => void getQuote(a!.id)}
              disabled={busy || !text}
              testID="get-quote"
            />
          </>
        )}
      </StateView>
    </Screen>
  );
}

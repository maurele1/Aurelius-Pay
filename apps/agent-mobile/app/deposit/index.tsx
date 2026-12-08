import { isValidAccountNumber, normalizeAccountNumber } from '@aurelius/ui/src/account-number';
import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { Body, Button, Field, Notice, Screen } from '@aurelius/ui/src/components';
import { parseAmountInput } from '@aurelius/ui/src/money';
import { useErrorText } from '@aurelius/ui/src/state';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServices } from '../../src/services';
import { useCashFlow } from '../../src/state/cash-flow';

/**
 * Deposit, step 1 (spec ch. 11): the customer's account number and the amount. The quote that
 * follows shows the verified short name and masked number, never the balance.
 */
export default function DepositStart() {
  const { t } = useTranslation();
  const { api, random } = useServices();
  const router = useRouter();
  const flow = useCashFlow();
  const errorText = useErrorText();
  const start = flow.get();
  const [number, setNumber] = useState(start.accountNumber ?? '');
  const [amount, setAmount] = useState(start.amountMinor ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const normalized = normalizeAccountNumber(number);
  const numberOk = isValidAccountNumber(normalized);
  // Amounts are typed in the till's currency (ADR-0026); the server refuses another one.
  const minor = start.currency ? parseAmountInput(amount, start.currency) : null;

  if (!start.tillId || !start.currency) {
    return (
      <Screen title={t('deposit.title')}>
        <Button label={t('common.back')} onPress={() => router.replace('/till')} />
      </Screen>
    );
  }

  const quote = async () => {
    if (!minor || !numberOk) return;
    setBusy(true);
    setError(null);
    const current = flow.get();
    // A retry of the same quote keeps its key; a changed number or amount is a new request.
    const same = current.accountNumber === normalized && current.amountMinor === minor;
    const key = (same && current.keys.quote) || newIdempotencyKey(random);
    flow.update({ accountNumber: normalized, amountMinor: minor, keys: { quote: key } });
    try {
      const q = await api.depositQuote(
        { tillId: start.tillId!, accountNumber: normalized, amountMinor: minor },
        key,
      );
      flow.update({ quote: q, keys: { quote: undefined, deposit: undefined } });
      router.push('/deposit/review');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('deposit.title')}>
      <Body muted>{t('deposit.body')}</Body>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Field
        label={t('deposit.number')}
        value={number}
        onChangeText={setNumber}
        autoCapitalize="characters"
        placeholder={t('deposit.numberPlaceholder')}
        testID="deposit-number"
      />
      {number.length >= 20 && !numberOk ? (
        <Notice tone="error">{t('deposit.invalidNumber')}</Notice>
      ) : null}
      <Field
        label={t('deposit.amount')}
        value={amount}
        onChangeText={setAmount}
        keyboardType="number-pad"
        testID="deposit-amount"
      />
      <Button
        label={t('deposit.quote')}
        onPress={() => void quote()}
        disabled={busy || !numberOk || !minor}
        testID="deposit-quote"
      />
    </Screen>
  );
}

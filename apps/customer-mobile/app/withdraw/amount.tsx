import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { Body, Button, Field, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { parseAmountInput } from '@aurelius/ui/src/money';
import { StateView, useErrorText } from '@aurelius/ui/src/state';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Account } from '../../src/api/client';
import { useServices } from '../../src/services';
import { useAccount } from '../../src/state/account';
import { useWithdrawFlow } from '../../src/state/withdraw-flow';

/** Withdrawal, step 2: the cash wanted, then the server's quote (fee and taxes on top). */
export default function WithdrawAmount() {
  const { t } = useTranslation();
  const router = useRouter();
  const account = useAccount();
  const point = useWithdrawFlow().get().point;
  if (!point) {
    return (
      <Screen title={t('withdraw.amountTitle')}>
        <Button label={t('common.back')} onPress={() => router.replace('/withdraw')} />
      </Screen>
    );
  }
  return (
    <Screen title={t('withdraw.amountTitle')}>
      <Heading>{point.name}</Heading>
      <Body muted>{`${point.agent_name} · ${point.address}, ${point.city}`}</Body>
      <StateView resource={account} emptyText={t('identity.pending')}>
        {(a) => <AmountForm account={a!} pointId={point.agent_point_id} />}
      </StateView>
    </Screen>
  );
}

function AmountForm({ account, pointId }: { account: Account; pointId: string }) {
  const { t } = useTranslation();
  const { api, random } = useServices();
  const router = useRouter();
  const flow = useWithdrawFlow();
  const errorText = useErrorText();
  const [text, setText] = useState(flow.get().amountMinor ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const minor = parseAmountInput(text, account.currency);

  const quote = async () => {
    if (!minor) return;
    setBusy(true);
    setError(null);
    const current = flow.get();
    // A retry of the same quote keeps its key; a new amount is a new request.
    const key = (current.amountMinor === minor && current.keys.quote) || newIdempotencyKey(random);
    flow.update({ amountMinor: minor, keys: { quote: key } });
    try {
      const q = await api.withdrawalQuote(
        { accountId: account.id, pointId, amountMinor: minor },
        key,
      );
      flow.update({ quote: q, keys: { quote: undefined, reserve: undefined }, sent: undefined });
      router.push('/withdraw/review');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Field
        label={t('withdraw.amount')}
        value={text}
        onChangeText={setText}
        keyboardType="number-pad"
        testID="withdraw-amount"
      />
      <Button
        label={t('withdraw.quote')}
        onPress={() => void quote()}
        disabled={busy || !minor}
        testID="withdraw-quote"
      />
    </>
  );
}

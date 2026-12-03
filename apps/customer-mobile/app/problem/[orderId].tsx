import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { Body, Button, Field, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Dispute, PaymentDisputeCategory, Receipt } from '../../src/api/client';
import { useServices } from '../../src/services';
import { Opened, problemsFor } from '../../src/ui/problems';

/**
 * Report a problem with a completed payment (spec ch. 23). The case is decided by support: no
 * automatic refund is promised. "I did not make this payment" also stops the account's debits
 * and ends the other sessions at once.
 */
export default function ProblemScreen() {
  const { t } = useTranslation();
  const { api } = useServices();
  const { orderId } = useLocalSearchParams<{ orderId: string }>();
  const receipt = useResource(() => api.receipt(orderId), [api, orderId]);
  return (
    <Screen title={t('problem.title')}>
      <StateView resource={receipt}>{(r) => <ProblemForm orderId={orderId} r={r} />}</StateView>
    </Screen>
  );
}

function ProblemForm({ orderId, r }: { orderId: string; r: Receipt }) {
  const { t } = useTranslation();
  const { api, random } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [category, setCategory] = useState<PaymentDisputeCategory | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<Dispute | null>(null);
  const key = useRef<string | null>(null);

  if (opened) return <Opened d={opened} onHome={() => router.replace('/home')} />;
  if (r.receipt_type !== 'FINAL') return <Notice>{t('problem.notFinal')}</Notice>;

  const send = async () => {
    if (!category) return;
    setBusy(true);
    setError(null);
    try {
      key.current ??= newIdempotencyKey(random);
      setOpened(await api.reportPaymentProblem(orderId, category, note.trim(), key.current));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Body>{t('problem.choose')}</Body>
      {problemsFor(r).map((c) => (
        <Button
          key={c}
          label={t(`problem.categories.${c}`)}
          onPress={() => {
            setCategory(c);
            key.current = null;
          }}
          variant={category === c ? 'primary' : 'secondary'}
          testID={`problem-${c}`}
        />
      ))}
      {category ? (
        <>
          <Body muted>{t(`problem.hints.${category}`)}</Body>
          {category === 'ACCOUNT_COMPROMISED' ? (
            <Notice tone="error">{t('problem.compromisedWarning')}</Notice>
          ) : null}
          <Field
            label={t('problem.note')}
            value={note}
            onChangeText={setNote}
            multiline
            testID="problem-note"
          />
          <Notice>{t('problem.noAutomaticRefund')}</Notice>
          <Button
            label={t('problem.send')}
            onPress={() => void send()}
            disabled={busy || note.trim().length < 3}
            variant="danger"
            testID="problem-send"
          />
        </>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
    </>
  );
}

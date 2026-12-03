import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { Body, Button, Field, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SupportSubjectKind, SupportTopic } from '../../src/api/client';
import { useServices } from '../../src/services';

const TOPICS: SupportTopic[] = ['STATUS', 'RECEIPT', 'AMOUNT', 'ACCOUNT', 'OTHER'];
const KINDS: SupportSubjectKind[] = [
  'PAYMENT',
  'REFUND',
  'CASH_DEPOSIT',
  'CASH_WITHDRAWAL',
  'SALARY',
  'NONE',
];

/**
 * Ask support about one operation, or a general question (spec ch. 23). Support sees that
 * operation only and never asks for the PIN or a code. A claim for money is a dispute.
 */
export default function NewSupportCase() {
  const { t } = useTranslation();
  const { api, random } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const params = useLocalSearchParams<{ kind?: string; id?: string }>();
  const kind = KINDS.find((k) => k === params.kind) ?? 'NONE';
  const subjectId = kind === 'NONE' ? undefined : params.id;
  const [topic, setTopic] = useState<SupportTopic | null>(kind === 'NONE' ? 'ACCOUNT' : 'STATUS');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<string | null>(null);

  const send = async () => {
    if (!topic) return;
    setBusy(true);
    setError(null);
    try {
      key.current ??= newIdempotencyKey(random);
      const c = await api.openSupportCase(
        {
          subject_kind: kind,
          ...(subjectId ? { subject_id: subjectId } : {}),
          topic,
          message: message.trim(),
        },
        key.current,
      );
      router.replace(`/support/${c.support_case_id}`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('support.newTitle')}>
      <Body>{t(`support.about.${kind}`)}</Body>
      {TOPICS.map((tp) => (
        <Button
          key={tp}
          label={t(`support.topics.${tp}`)}
          onPress={() => {
            setTopic(tp);
            key.current = null;
          }}
          variant={topic === tp ? 'primary' : 'secondary'}
          testID={`support-topic-${tp}`}
        />
      ))}
      <Field
        label={t('support.message')}
        value={message}
        onChangeText={setMessage}
        multiline
        testID="support-message"
      />
      <Notice>{t('support.neverAsked')}</Notice>
      <Button
        label={t('support.send')}
        onPress={() => void send()}
        disabled={busy || message.trim().length < 3}
        testID="support-send"
      />
      {error ? <Notice tone="error">{error}</Notice> : null}
    </Screen>
  );
}

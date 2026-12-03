import { Body, Button, Field, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';
import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SupportCase } from '../../src/api/client';
import { useServices } from '../../src/services';

/** One support case: the conversation with support, and an answer while it is open. */
export default function SupportCaseScreen() {
  const { t } = useTranslation();
  const { api } = useServices();
  const { id } = useLocalSearchParams<{ id: string }>();
  const res = useResource(() => api.supportCase(id), [api, id]);
  return (
    <Screen title={t('support.caseTitle')}>
      <StateView resource={res}>{(c) => <Conversation initial={c} />}</StateView>
    </Screen>
  );
}

function Conversation({ initial }: { initial: SupportCase }) {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const errorText = useErrorText();
  const [c, setC] = useState(initial);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      setC(await api.replySupportCase(c.support_case_id, message.trim()));
      setMessage('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Heading testID="support-status">
        {t('support.reference', { reference: c.reference })} · {t(`support.statuses.${c.status}`)}
      </Heading>
      {c.messages.map((m, n) => (
        <Body key={n} muted={m.from === 'ME'}>
          {`${m.from === 'ME' ? t('support.me') : t('support.team')} · ${new Date(
            m.created_at,
          ).toLocaleString(i18n.language)}\n${m.body}`}
        </Body>
      ))}
      <Notice>{t('support.neverAsked')}</Notice>
      {c.status !== 'CLOSED' ? (
        <>
          <Field
            label={t('support.answer')}
            value={message}
            onChangeText={setMessage}
            multiline
            testID="support-reply"
          />
          <Button
            label={t('support.send')}
            onPress={() => void send()}
            disabled={busy || message.trim().length < 3}
            testID="support-reply-send"
          />
        </>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
    </>
  );
}

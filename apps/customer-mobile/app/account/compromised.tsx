import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { Body, Button, Field, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';
import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Dispute } from '../../src/api/client';
import { useServices } from '../../src/services';
import { Opened } from '../../src/ui/problems';

/**
 * "Someone else uses my account" (spec ch. 16, 23): debits stop at once on the person's accounts
 * and every other session ends. Consultation and incoming money stay. Support lifts it.
 */
export default function CompromisedScreen() {
  const { t } = useTranslation();
  const { api, random } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<Dispute | null>(null);
  const key = useRef<string | null>(null);

  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      key.current ??= newIdempotencyKey(random);
      setOpened(await api.reportAccountCompromised(note.trim(), key.current));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('problem.compromisedTitle')}>
      {opened ? (
        <Opened d={opened} onHome={() => router.replace('/home')} />
      ) : (
        <>
          <Body>{t('problem.compromisedBody')}</Body>
          <Notice tone="error">{t('problem.compromisedWarning')}</Notice>
          <Field
            label={t('problem.note')}
            value={note}
            onChangeText={setNote}
            multiline
            testID="compromised-note"
          />
          <Button
            label={t('problem.compromisedSend')}
            onPress={() => void send()}
            disabled={busy || note.trim().length < 3}
            variant="danger"
            testID="compromised-send"
          />
          {error ? <Notice tone="error">{error}</Notice> : null}
        </>
      )}
    </Screen>
  );
}

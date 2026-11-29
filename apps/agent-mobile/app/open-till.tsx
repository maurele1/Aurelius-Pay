import { Body, Button, Field, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServices } from '../src/services';

/** Opening count (ADR-0008): the cash in the till now. A declaration, never a bank proof. */
export default function OpenTill() {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const params = useLocalSearchParams<{ pointId?: string; name?: string }>();
  const [count, setCount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clean = count.replace(/[\s\u202f\u00a0]/g, '');
  const valid = /^(0|[1-9]\d{0,18})$/.test(clean);

  const open = async () => {
    if (!params.pointId) return;
    setBusy(true);
    setError(null);
    try {
      await api.openTill(params.pointId, clean);
      router.replace('/till');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('openTill.title', { name: params.name ?? '' })}>
      <Body muted>{t('openTill.body')}</Body>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Field
        label={t('openTill.count')}
        value={count}
        onChangeText={setCount}
        keyboardType="number-pad"
        testID="opening-count"
      />
      <Button
        label={t('openTill.action')}
        onPress={() => void open()}
        disabled={busy || !valid || !params.pointId}
        testID="open-till"
      />
    </Screen>
  );
}

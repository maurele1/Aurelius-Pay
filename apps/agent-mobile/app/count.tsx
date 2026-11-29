import { Body, Button, Field, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { formatMinor } from '@aurelius/ui/src/money';
import { StateView, useErrorText } from '@aurelius/ui/src/state';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Till, TillCount } from '../src/api/client';
import { useServices } from '../src/services';
import { useOpenTill } from '../src/state/open-till';

/**
 * Interim or closing count (ADR-0008): the operator declares the cash it counted; the server
 * computes the variance. A large variance is reviewed by another person, never the counter.
 */
export default function Count() {
  const { t } = useTranslation();
  const params = useLocalSearchParams<{ kind?: string }>();
  const kind = params.kind === 'CLOSING' ? 'CLOSING' : 'INTERIM';
  const till = useOpenTill();
  return (
    <Screen title={t(kind === 'CLOSING' ? 'count.closeTitle' : 'count.interimTitle')}>
      <StateView resource={till} emptyText={t('till.none')}>
        {(open) =>
          open ? <CountForm till={open} kind={kind} /> : <Body muted>{t('till.none')}</Body>
        }
      </StateView>
    </Screen>
  );
}

function CountForm({ till, kind }: { till: Till; kind: 'INTERIM' | 'CLOSING' }) {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TillCount | null>(null);
  const clean = value.replace(/[\s\u202f\u00a0]/g, '');
  const valid = /^(0|[1-9]\d{0,18})$/.test(clean);
  const money = (m: string) => formatMinor(m, till.currency, i18n.language);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      setResult(await api.countTill(till.till_id, kind, clean));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (result) {
    return (
      <>
        <Row label={t('count.counted')} value={money(result.counted_minor)} />
        <Row label={t('count.expected')} value={money(result.expected_minor)} />
        <Row label={t('count.variance')} value={money(result.variance_minor)} strong />
        {result.requires_review ? <Notice>{t('count.review')}</Notice> : null}
        {kind === 'CLOSING' ? <Notice>{t('count.closed')}</Notice> : null}
        <Button
          label={t('common.continue')}
          onPress={() => router.replace(kind === 'CLOSING' ? '/points' : '/till')}
          testID="count-done"
        />
      </>
    );
  }
  return (
    <>
      <Body muted>{t(kind === 'CLOSING' ? 'count.closeBody' : 'count.interimBody')}</Body>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Field
        label={t('count.amount')}
        value={value}
        onChangeText={setValue}
        keyboardType="number-pad"
        testID="count-amount"
      />
      <Button
        label={t(kind === 'CLOSING' ? 'count.closeAction' : 'count.interimAction')}
        onPress={() => void submit()}
        disabled={busy || !valid}
        variant={kind === 'CLOSING' ? 'danger' : 'primary'}
        testID="count-submit"
      />
    </>
  );
}

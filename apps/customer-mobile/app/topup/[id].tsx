import { Body, Button, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { formatMinor } from '@aurelius/ui/src/money';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Linking } from 'react-native';
import type { WalletTopup } from '../../src/api/client';
import { useServices } from '../../src/services';

const POLL_MS = 5000;

/**
 * A top-up as the server sees it (ADR-0029, ADR-0030). While it waits, the customer approves on
 * the paying phone or on the card page; the screen asks the server again every few seconds. Only the operator's confirmation
 * credits the account: this screen never decides the outcome.
 */
export default function TopupStatus() {
  const { t } = useTranslation();
  const { api } = useServices();
  const params = useLocalSearchParams<{ id?: string }>();
  const id = params.id ?? '';
  const topup = useResource(() => api.topup(id), [api, id]);
  return (
    <Screen title={t('topup.statusTitle')}>
      <StateView resource={topup}>{(tu) => <TopupView initial={tu} />}</StateView>
    </Screen>
  );
}

function TopupView({ initial }: { initial: WalletTopup }) {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [tu, setTu] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const money = (m: string) => formatMinor(m, tu.currency, i18n.language);
  const pending = tu.status === 'PENDING';

  const refresh = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      setTu(await api.topup(tu.wallet_topup_id));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }, [api, errorText, tu.wallet_topup_id]);

  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [pending, refresh]);

  return (
    <>
      <Heading testID="topup-status">{t(`topup.status.${tu.status}`)}</Heading>
      {pending && tu.method === 'CARD' ? <Notice>{t('topup.finishOnCardPage')}</Notice> : null}
      {pending && tu.payer_phone ? (
        <Notice>{t('topup.approveOnPhone', { phone: tu.payer_phone })}</Notice>
      ) : null}
      {pending && tu.hosted_page_url ? (
        <Button
          label={t('topup.openCardPage')}
          onPress={() => void Linking.openURL(tu.hosted_page_url!).catch(() => {})}
          testID="topup-open-card-page"
        />
      ) : null}
      {tu.charged_back ? <Notice tone="error">{t('topup.chargedBack')}</Notice> : null}
      {tu.status === 'FAILED' ? <Notice tone="error">{t('topup.failedBody')}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Row label={t('topup.methodLabel')} value={t(`topup.method.${tu.method}`)} />
      <Row label={t('topup.credited')} value={money(tu.principal_minor)} />
      <Row label={t('topup.total')} value={money(tu.total_minor)} strong />
      <Row label={t('topup.reference')} value={tu.reference} />
      {tu.simulation ? <Body muted>{t('topup.simulation')}</Body> : null}
      {pending ? (
        <Button
          label={t('common.refresh')}
          onPress={() => void refresh()}
          disabled={busy}
          variant="secondary"
          testID="topup-refresh"
        />
      ) : (
        <Button label={t('topup.home')} onPress={() => router.replace('/home')} />
      )}
    </>
  );
}

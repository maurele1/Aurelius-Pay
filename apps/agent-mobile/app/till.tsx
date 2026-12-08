import { Body, Button, Heading, Row, Screen } from '@aurelius/ui/src/components';
import { formatMinor } from '@aurelius/ui/src/money';
import { StateView, useResource } from '@aurelius/ui/src/state';
import { Redirect, useFocusEffect, useRouter } from 'expo-router';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { Till } from '../src/api/client';
import { useServices } from '../src/services';
import { useCashFlow } from '../src/state/cash-flow';
import { useOpenTill } from '../src/state/open-till';

/**
 * The operator's open till (spec ch. 11 "deux réserves"): the cash it should hold by the server's
 * records, what came in and went out. The electronic float is never shown to an operator.
 */
export default function TillScreen() {
  const { t } = useTranslation();
  const till = useOpenTill();
  useFocusEffect(useCallback(() => till.reload(), [till.reload]));
  return (
    <Screen title={t('till.title')}>
      <StateView resource={till}>
        {(open) => (open ? <TillContent till={open} /> : <Redirect href="/points" />)}
      </StateView>
    </Screen>
  );
}

function TillContent({ till }: { till: Till }) {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const flow = useCashFlow();
  const point = useResource(() => api.point(till.agent_point_id), [api, till.agent_point_id]);
  const money = (m: string) => formatMinor(m, till.currency, i18n.language);
  return (
    <>
      <StateView resource={point}>
        {(p) => <Heading testID="point-name">{`${p.name} · ${p.agent_name}`}</Heading>}
      </StateView>
      <Body muted>
        {t('till.openedAt', { time: new Date(till.opened_at).toLocaleString(i18n.language) })}
      </Body>
      <Row label={t('till.expected')} value={money(till.expected_cash_minor)} strong />
      <Body muted>{t('till.expectedNotice')}</Body>
      <Row
        label={t('till.deposits', { count: till.deposits.count })}
        value={money(till.deposits.cash_in_minor)}
      />
      <Row
        label={t('till.withdrawals', { count: till.withdrawals.count })}
        value={money(till.withdrawals.cash_out_minor)}
      />
      <Button
        label={t('till.deposit')}
        onPress={() => {
          flow.reset({ tillId: till.till_id, currency: till.currency });
          router.push('/deposit');
        }}
        testID="go-deposit"
      />
      <Button
        label={t('till.withdrawal')}
        onPress={() => router.push('/withdrawal')}
        testID="go-withdrawal"
      />
      <Button
        label={t('till.interim')}
        onPress={() => router.push({ pathname: '/count', params: { kind: 'INTERIM' } })}
        variant="secondary"
        testID="go-interim"
      />
      <Button
        label={t('till.close')}
        onPress={() => router.push({ pathname: '/count', params: { kind: 'CLOSING' } })}
        variant="secondary"
        testID="go-close"
      />
    </>
  );
}

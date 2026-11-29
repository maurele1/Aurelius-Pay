import { Body, Button, Heading, Screen } from '@aurelius/ui/src/components';
import { formatMinor } from '@aurelius/ui/src/money';
import { StateView, useResource } from '@aurelius/ui/src/state';
import { colors, radius, space } from '@aurelius/ui/src/theme';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, Text, View } from 'react-native';
import type { Till } from '../../src/api/client';
import { useServices } from '../../src/services';
import { useOpenTill } from '../../src/state/open-till';

/**
 * Withdrawals waiting at this point (spec ch. 11, step 5): the customer started them in the
 * customer app. The list shows the short name, the masked number and the cash, never the code:
 * the customer gives the code, or shows its QR.
 */
export default function Withdrawals() {
  const { t } = useTranslation();
  const till = useOpenTill();
  return (
    <Screen title={t('withdrawal.title')}>
      <StateView resource={till}>
        {(open) => (open ? <Pending till={open} /> : <Body muted>{t('till.none')}</Body>)}
      </StateView>
    </Screen>
  );
}

function Pending({ till }: { till: Till }) {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const list = useResource(
    async () => (await api.pendingWithdrawals(till.agent_point_id)).withdrawals,
    [api, till.agent_point_id],
    (w) => w.length === 0,
  );
  useFocusEffect(useCallback(() => list.reload(), [list.reload]));
  return (
    <>
      <Body muted>{t('withdrawal.body')}</Body>
      <Button
        label={t('withdrawal.scan')}
        onPress={() => router.push('/withdrawal/scan')}
        testID="go-scan"
      />
      <Heading>{t('withdrawal.pending')}</Heading>
      <StateView resource={list} emptyText={t('withdrawal.none')}>
        {(items) => (
          <View style={{ gap: space.sm }}>
            {items.map((w) => (
              <Pressable
                key={w.cash_operation_id}
                accessibilityRole="button"
                testID={`withdrawal-${w.cash_operation_id}`}
                onPress={() =>
                  router.push({
                    pathname: '/withdrawal/code',
                    params: { id: w.cash_operation_id },
                  })
                }
                style={{ backgroundColor: colors.surface, borderRadius: radius, padding: space.md }}
              >
                <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                  <Text style={{ color: colors.text, fontWeight: '600' }}>
                    {w.customer?.display_name ?? '—'}
                  </Text>
                  <Text style={{ color: colors.text, fontWeight: '600' }}>
                    {formatMinor(w.cash_out_minor, w.currency, i18n.language)}
                  </Text>
                </View>
                <Text style={{ color: colors.muted }}>
                  {w.customer?.account_number_masked ?? ''}
                </Text>
                <Text style={{ color: colors.muted, fontSize: 12 }}>
                  {t('withdrawal.until', {
                    time: new Date(w.code_expires_at).toLocaleTimeString(i18n.language, {
                      hour: '2-digit',
                      minute: '2-digit',
                    }),
                  })}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
      </StateView>
      <Button label={t('common.refresh')} onPress={list.reload} variant="secondary" />
    </>
  );
}

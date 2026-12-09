import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Pressable, Text, View } from 'react-native';
import type { ActivityItem } from '../api/client';
import { formatMinor } from '@aurelius/ui/src/money';
import { colors, radius, space } from '@aurelius/ui/src/theme';

/** One payment in a list. Sent: opens the order and its receipt. Received: no order to open. */
export function ActivityRow({ item }: { item: ActivityItem }) {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const incoming = item.direction === 'IN';
  const refund = item.kind === 'REFUND';
  const cash = item.kind === 'CASH_DEPOSIT';
  const withdrawal = item.kind === 'CASH_WITHDRAWAL';
  const salary = item.kind === 'SALARY';
  const topup = item.kind === 'TOPUP';
  const abroad = item.kind === 'INBOUND_TRANSFER';
  const chargeback = item.kind === 'CARD_CHARGEBACK';
  const name = item.counterparty.display_name;
  const amount = `${incoming ? '+' : '−'}${formatMinor(item.amount_minor, item.currency, i18n.language)}`;
  const content = (
    <View
      style={{
        backgroundColor: colors.surface,
        borderRadius: radius,
        padding: space.md,
        gap: space.xs,
      }}
      testID={`activity-${item.activity_id}`}
    >
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Text style={{ color: colors.text, fontWeight: '600' }}>
          {t(
            topup
              ? 'history.topupBy'
              : abroad
                ? 'history.fromAbroad'
                : chargeback
                  ? 'history.cardChargeback'
                  : salary
                    ? 'history.salaryFrom'
                    : refund
                      ? 'history.refundFrom'
                      : cash
                        ? 'history.cashDepositAt'
                        : withdrawal
                          ? 'history.cashWithdrawalAt'
                          : incoming
                            ? 'history.receivedFrom'
                            : 'history.sentTo',
            {
              name,
              period: item.salary_period ?? '',
              method: topup ? t(`topup.method.${name}`) : '',
            },
          )}
        </Text>
        <Text style={{ color: incoming ? colors.success : colors.text, fontWeight: '600' }}>
          {amount}
        </Text>
      </View>
      <Text style={{ color: item.state === 'FAILED' ? colors.danger : colors.muted }}>
        {t(`status.${item.state}`)}
      </Text>
      {abroad && item.inbound ? (
        <Text style={{ color: colors.muted }}>
          {t('history.inboundDetail', {
            amount: formatMinor(
              item.inbound.source_amount_minor,
              item.inbound.source_currency,
              i18n.language,
            ),
          })}
        </Text>
      ) : null}
      {/* A refund returns what was paid; the original fee and taxes are not refunded (TC-E05). */}
      {refund ? <Text style={{ color: colors.muted }}>{t('history.refundNotice')}</Text> : null}
      {!incoming && item.fee_minor && item.tax_total_minor ? (
        <Text style={{ color: colors.muted }}>
          {t('history.feesAndTaxes', {
            fee: formatMinor(item.fee_minor, item.currency, i18n.language),
            tax: formatMinor(item.tax_total_minor, item.currency, i18n.language),
          })}
        </Text>
      ) : null}
      <Text style={{ color: colors.muted, fontSize: 12 }}>
        {new Date(item.occurred_at).toLocaleString(i18n.language)}
      </Text>
    </View>
  );
  if ((topup || chargeback) && item.wallet_topup_id) {
    return (
      <Pressable
        accessibilityRole="button"
        onPress={() =>
          router.push({ pathname: '/topup/[id]', params: { id: item.wallet_topup_id! } })
        }
      >
        {content}
      </Pressable>
    );
  }
  if (abroad && item.inbound_transfer_id) {
    return (
      <Pressable
        accessibilityRole="button"
        onPress={() =>
          router.push({
            pathname: '/diaspora/received/[id]',
            params: { id: item.inbound_transfer_id! },
          })
        }
      >
        {content}
      </Pressable>
    );
  }
  if (withdrawal && item.cash_operation_id) {
    return (
      <Pressable
        accessibilityRole="button"
        onPress={() =>
          router.push({ pathname: '/withdraw/[id]', params: { id: item.cash_operation_id! } })
        }
      >
        {content}
      </Pressable>
    );
  }
  if (incoming || !item.order_id) return content;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() =>
        router.push({ pathname: '/receipt/[orderId]', params: { orderId: item.order_id! } })
      }
    >
      {content}
    </Pressable>
  );
}

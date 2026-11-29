import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Order } from '../../src/api/client';
import { errorKey } from '../../src/i18n';
import { formatMinor } from '@aurelius/ui/src/money';
import { useServices } from '../../src/services';
import { useSendFlow } from '../../src/state/send-flow';
import { Body, Button, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

type View = 'COMPLETED' | 'PENDING' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';

function viewOf(order: Order | undefined): View {
  switch (order?.status) {
    case 'COMPLETED':
      return 'COMPLETED';
    case 'AWAITING_REVIEW':
    case 'AUTHORIZED':
    case 'PROCESSING':
      return 'PENDING';
    case 'FAILED':
      return 'FAILED';
    case 'CANCELLED':
    case 'EXPIRED':
      return 'CANCELLED';
    default:
      return 'UNKNOWN';
  }
}

/** Server status (spec ch. 3): a payment being checked is clearly not a failed one. */
export default function Status() {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const flow = useSendFlow();
  const errorText = useErrorText();
  const params = useLocalSearchParams<{
    unknown?: string;
    refused?: string;
    reason?: string;
  }>();
  const [order, setOrder] = useState(flow.get().order);
  const [unknown, setUnknown] = useState(params.unknown === '1');
  const [message, setMessage] = useState<string | null>(null);
  const [favorite, setFavorite] = useState(false);
  const view: View = params.refused ? 'FAILED' : unknown ? 'UNKNOWN' : viewOf(order);

  const check = async () => {
    if (!order) return;
    setMessage(null);
    try {
      const fresh = await api.order(order.order_id);
      flow.update({ order: fresh });
      setOrder(fresh);
      setUnknown(false);
      if (fresh.status === 'AWAITING_AUTHORIZATION') router.replace('/send/pin');
    } catch (e) {
      setMessage(errorText(e));
    }
  };

  const addFavorite = async () => {
    if (!order) return;
    try {
      await api.addFavorite({ order_id: order.order_id });
      setFavorite(true);
    } catch (e) {
      setMessage(errorText(e));
    }
  };

  return (
    <Screen title={view === 'UNKNOWN' ? t('status.checkAgain') : t(`status.${view}`)}>
      {order ? (
        <Body>{`${order.recipient.display_name} · ${formatMinor(order.total_debit_minor, order.currency, i18n.language)}`}</Body>
      ) : null}
      {view === 'PENDING' ? <Notice>{t('status.pendingBody')}</Notice> : null}
      {view === 'UNKNOWN' ? <Notice>{t('status.unknownBody')}</Notice> : null}
      {params.refused ? (
        <Notice tone="error">
          {params.reason && i18n.exists(`errors.reasons.${params.reason}`)
            ? t(`errors.reasons.${params.reason}`)
            : t(errorKey(params.refused))}
        </Notice>
      ) : null}
      {message ? <Notice tone="error">{message}</Notice> : null}
      {view === 'UNKNOWN' || view === 'PENDING' ? (
        <Button label={t('status.checkAgain')} onPress={() => void check()} testID="check-status" />
      ) : null}
      {order && view !== 'UNKNOWN' && !params.refused ? (
        <Button
          label={t('status.receipt')}
          onPress={() =>
            router.push({ pathname: '/receipt/[orderId]', params: { orderId: order.order_id } })
          }
          variant="secondary"
        />
      ) : null}
      {view === 'COMPLETED' && order?.operation_type === 'INTERNAL_TRANSFER' ? (
        <Button
          label={favorite ? t('send.favoriteAdded') : t('send.addFavorite')}
          onPress={() => void addFavorite()}
          disabled={favorite}
          variant="secondary"
        />
      ) : null}
      {flow.get().contribution ? (
        <Button
          label={t('groups.backToCalendar')}
          onPress={() =>
            router.replace({
              pathname: '/groups/[id]/schedule',
              params: { id: flow.get().contribution!.group_id },
            })
          }
          variant="secondary"
          testID="back-to-calendar"
        />
      ) : null}
      <Button
        label={t('status.home')}
        onPress={() => router.replace('/home')}
        variant="secondary"
        testID="go-home"
      />
    </Screen>
  );
}

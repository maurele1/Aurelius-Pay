import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PaymentRequest } from '../../src/api/client';
import { formatMinor } from '@aurelius/ui/src/money';
import { useServices } from '../../src/services';
import { useSendFlow } from '../../src/state/send-flow';
import { requestStatusKey } from '../../src/ui/request-status';
import { Body, Button, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';

/**
 * One payment request (ADR-0019). The payer sees who asks (name verified by the server), the
 * amount and the reason, then pays it with the usual review and PIN, declines it, or blocks the
 * creator. Opening this screen never debits. The creator can cancel while it is open.
 */
export default function RequestScreen() {
  const { t } = useTranslation();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { api } = useServices();
  const request = useResource(() => api.paymentRequest(id), [api, id]);
  return (
    <Screen title={t('requests.one')}>
      <StateView resource={request}>
        {(r) => <RequestContent request={r} reload={request.reload} />}
      </StateView>
    </Screen>
  );
}

function RequestContent({ request: r, reload }: { request: PaymentRequest; reload: () => void }) {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const flow = useSendFlow();
  const errorText = useErrorText();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const incoming = r.direction === 'INCOMING';
  const open = r.status === 'OPEN' && !r.payment_in_progress;

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const pay = () =>
    act(async () => {
      const lookup = await api.lookupRequest(r.request_id);
      flow.reset({
        lookup,
        amountMinor: r.amount_minor,
        request: { request_id: r.request_id, amount_minor: r.amount_minor, reason: r.reason },
      });
      router.push('/send/amount');
    });

  return (
    <>
      <Heading>{incoming ? t('requests.from') : t('requests.to')}</Heading>
      <Body>
        {incoming
          ? `${r.payee.display_name} · ${r.payee.account_number_masked}`
          : `${r.payer.display_name} · ${r.payer.ap_code_display ?? r.payer.account_number_masked}`}
      </Body>
      {incoming && r.payee.account_kind === 'BUSINESS' ? (
        <Body muted>{t('requests.business')}</Body>
      ) : null}
      <Row
        label={t('requests.amount')}
        value={formatMinor(r.amount_minor, r.currency, i18n.language)}
        strong
      />
      {r.reason ? <Row label={t('requests.reason')} value={r.reason} /> : null}
      <Row label={t('requests.statusLabel')} value={t(requestStatusKey(r.status))} />
      {r.payment_in_progress ? <Notice>{t('requests.inProgress')}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {incoming && open ? (
        <>
          <Body muted>{t('requests.payNotice')}</Body>
          <Button
            label={t('requests.pay')}
            onPress={() => void pay()}
            disabled={busy}
            testID="request-pay"
          />
          <Button
            label={t('requests.decline')}
            onPress={() =>
              void act(() =>
                api.declinePaymentRequest(r.request_id, { block: false, report: false }),
              )
            }
            variant="secondary"
            disabled={busy}
            testID="request-decline"
          />
        </>
      ) : null}
      {incoming ? (
        <Button
          label={t('requests.blockReport')}
          onPress={() =>
            void act(() => api.declinePaymentRequest(r.request_id, { block: true, report: true }))
          }
          variant="secondary"
          disabled={busy}
          testID="request-block"
        />
      ) : null}
      {!incoming && open ? (
        <Button
          label={t('requests.cancel')}
          onPress={() => void act(() => api.cancelPaymentRequest(r.request_id))}
          variant="secondary"
          disabled={busy}
          testID="request-cancel"
        />
      ) : null}
      {r.paid_order_id ? (
        <Button
          label={t('requests.receipt')}
          onPress={() =>
            router.push({ pathname: '/receipt/[orderId]', params: { orderId: r.paid_order_id! } })
          }
          variant="secondary"
        />
      ) : null}
    </>
  );
}

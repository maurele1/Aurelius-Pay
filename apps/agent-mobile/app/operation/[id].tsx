import { isAppError } from '@aurelius/ui/src/api/errors';
import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { Body, Button, Field, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { formatMinor } from '@aurelius/ui/src/money';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type Deposit, isWithdrawal, type Withdrawal } from '../../src/api/client';
import { useServices } from '../../src/services';

/** One cash operation as the server sees it: a deposit's receipt, or a withdrawal's next step. */
export default function Operation() {
  const { t } = useTranslation();
  const { api } = useServices();
  const params = useLocalSearchParams<{ id?: string }>();
  const id = params.id ?? '';
  const op = useResource(() => api.operation(id), [api, id]);
  return (
    <Screen title={t('operation.title')}>
      <StateView resource={op}>
        {(o) =>
          isWithdrawal(o) ? <WithdrawalView initial={o} /> : <DepositView op={o} />
        }
      </StateView>
    </Screen>
  );
}

function DepositView({ op }: { op: Deposit }) {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const money = (m: string) => formatMinor(m, op.currency, i18n.language);
  return (
    <>
      <Heading testID="operation-status">{t(`deposit.status.${op.status}`)}</Heading>
      <Row label={t('operation.receipt')} value={op.receipt_number} />
      {op.recipient ? (
        <Row
          label={t('deposit.customer')}
          value={`${op.recipient.display_name} · ${op.recipient.account_number_masked}`}
        />
      ) : null}
      <Row label={t('deposit.credited')} value={money(op.principal_minor)} />
      <Row label={t('deposit.cashIn')} value={money(op.cash_in_minor)} strong />
      {op.commission_minor ? (
        <Row label={t('deposit.commission')} value={money(op.commission_minor)} />
      ) : null}
      {op.completed_at ? (
        <Body muted>{new Date(op.completed_at).toLocaleString(i18n.language)}</Body>
      ) : null}
      <Button label={t('operation.backToTill')} onPress={() => router.replace('/till')} />
    </>
  );
}

/**
 * A withdrawal at the counter (ADR-0009): start the handover, then confirm the cash was handed
 * over; the customer is debited only then. If anything is in doubt, the operator reports it:
 * the operation becomes a case for operations and the funds stay reserved. Never hand the cash
 * over a second time.
 */
function WithdrawalView({ initial }: { initial: Withdrawal }) {
  const { t, i18n } = useTranslation();
  const { api, random } = useServices();
  const [op, setOp] = useState(initial);
  const router = useRouter();
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reporting, setReporting] = useState(false);
  const [note, setNote] = useState('');
  const reportKey = useRef<string | null>(null);
  const money = (m: string) => formatMinor(m, op.currency, i18n.language);

  /** Reads the operation again: after any step, the server's state decides what comes next. */
  const refresh = async () => {
    const fresh = await api.operation(op.cash_operation_id).catch(() => null);
    if (fresh && isWithdrawal(fresh)) setOp(fresh);
  };

  const act = async (step: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await step();
    } catch (e) {
      // CASH_DELIVERY_UNCERTAIN, or a lost answer: never guess, read the state again.
      setError(isAppError(e) && e.offline ? t('operation.unknown') : errorText(e));
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  const report = () =>
    act(async () => {
      reportKey.current ??= newIdempotencyKey(random);
      await api.reportUncertainDelivery(op.cash_operation_id, note.trim(), reportKey.current);
      setReporting(false);
    });

  return (
    <>
      <Heading testID="operation-status">{t(`withdrawal.status.${op.status}`)}</Heading>
      <Row
        label={t('withdrawal.customer')}
        value={`${op.customer?.display_name ?? '—'} · ${op.customer?.account_number_masked ?? ''}`}
      />
      <Row label={t('withdrawal.cashOut')} value={money(op.cash_out_minor)} strong />
      <Row label={t('operation.receipt')} value={op.receipt_number} />
      {op.commission_minor && op.status === 'COMPLETED' ? (
        <Row label={t('deposit.commission')} value={money(op.commission_minor)} />
      ) : null}
      {op.dispute_reference ? (
        <Notice>{t('withdrawal.disputed', { reference: op.dispute_reference })}</Notice>
      ) : null}
      {op.status === 'DISPUTED' && !op.dispute_reference ? (
        <Notice>{t('withdrawal.disputedByCustomer')}</Notice>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}

      {op.status === 'ACCEPTED' ? (
        <>
          <Notice>{t('withdrawal.readyBody', { amount: money(op.cash_out_minor) })}</Notice>
          <Button
            label={t('withdrawal.start')}
            onPress={() => void act(() => api.startDelivery(op.cash_operation_id))}
            disabled={busy}
            testID="delivery-start"
          />
        </>
      ) : null}
      {op.status === 'DELIVERY_IN_PROGRESS' || op.status === 'DELIVERY_DECLARED' ? (
        <>
          <Notice>{t('withdrawal.handingBody')}</Notice>
          <Button
            label={t('withdrawal.confirm', { amount: money(op.cash_out_minor) })}
            onPress={() => void act(() => api.confirmDelivery(op.cash_operation_id))}
            disabled={busy || reporting}
            testID="delivery-confirm"
          />
          {reporting ? (
            <>
              <Field
                label={t('withdrawal.reportNote')}
                value={note}
                onChangeText={setNote}
                multiline
                testID="report-note"
              />
              <Button
                label={t('withdrawal.reportSend')}
                onPress={() => void report()}
                disabled={busy || note.trim().length < 3}
                variant="danger"
                testID="report-send"
              />
            </>
          ) : (
            <Button
              label={t('withdrawal.report')}
              onPress={() => setReporting(true)}
              variant="secondary"
              testID="report"
            />
          )}
        </>
      ) : null}
      <Button
        label={t('operation.backToTill')}
        onPress={() => router.replace('/till')}
        variant="secondary"
      />
    </>
  );
}

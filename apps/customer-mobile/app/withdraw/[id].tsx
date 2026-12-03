import { isAppError } from '@aurelius/ui/src/api/errors';
import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { Body, Button, Field, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { formatMinor } from '@aurelius/ui/src/money';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';
import { colors, space } from '@aurelius/ui/src/theme';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Text, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import type { Withdrawal } from '../../src/api/client';
import { useServices } from '../../src/services';
import { useWithdrawFlow } from '../../src/state/withdraw-flow';

const CANCELLABLE = ['FUNDS_RESERVED', 'ACCEPTED'];
const HANDED_OVER = ['DELIVERY_IN_PROGRESS', 'DELIVERY_DECLARED', 'COMPLETED'];

/**
 * A withdrawal as the server sees it (ADR-0009). Right after confirming, the code and its QR are
 * shown once, for the agent; the server keeps only their hash. Until the handover starts the
 * customer may cancel, which releases the funds. Cash not received opens a case: the funds stay
 * reserved and operations decide, without any promised refund.
 */
export default function WithdrawalScreen() {
  const { t } = useTranslation();
  const { api } = useServices();
  const params = useLocalSearchParams<{ id?: string }>();
  const id = params.id ?? '';
  const op = useResource(() => api.withdrawal(id), [api, id]);
  return (
    <Screen title={t('withdraw.statusTitle')}>
      <StateView resource={op}>{(w) => <WithdrawalView initial={w} />}</StateView>
    </Screen>
  );
}

function WithdrawalView({ initial }: { initial: Withdrawal }) {
  const { t, i18n } = useTranslation();
  const { api, random } = useServices();
  const router = useRouter();
  const flow = useWithdrawFlow();
  const errorText = useErrorText();
  const [op, setOp] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reporting, setReporting] = useState(false);
  const [note, setNote] = useState('');
  const reportKey = useRef<string | null>(null);
  const reserved = flow.get().reserved;
  const code =
    reserved?.cash_operation_id === op.cash_operation_id ? reserved.withdrawal_code : null;
  const qr = reserved?.cash_operation_id === op.cash_operation_id ? reserved.qr_payload : null;
  const money = (m: string) => formatMinor(m, op.currency, i18n.language);
  const time = (iso: string) =>
    new Date(iso).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });

  const act = async (step: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await step();
    } catch (e) {
      setError(isAppError(e) && e.offline ? t('withdraw.unknownState') : errorText(e));
    } finally {
      // The server's state decides what comes next.
      const fresh = await api.withdrawal(op.cash_operation_id).catch(() => null);
      if (fresh) setOp(fresh);
      setBusy(false);
    }
  };

  const cancel = () =>
    act(async () => {
      await api.cancelWithdrawal(op.cash_operation_id);
      flow.update({ reserved: undefined });
    });
  const report = () =>
    act(async () => {
      reportKey.current ??= newIdempotencyKey(random);
      await api.reportCashNotReceived(op.cash_operation_id, note.trim(), reportKey.current);
      setReporting(false);
    });

  const waiting = op.status === 'FUNDS_RESERVED';
  return (
    <>
      <Heading testID="withdrawal-status">{t(`withdraw.status.${op.status}`)}</Heading>
      <Body>{`${op.agent.point_name} · ${op.agent.agent_name}`}</Body>
      <Row label={t('withdraw.cashOut')} value={money(op.cash_out_minor)} />
      {op.total_debit_minor ? (
        <Row
          label={t(op.status === 'COMPLETED' ? 'withdraw.debited' : 'withdraw.total')}
          value={money(op.total_debit_minor)}
          strong
        />
      ) : null}
      <Row label={t('withdraw.receipt')} value={op.receipt_number} />
      {waiting && code ? (
        <View style={{ alignItems: 'center', gap: space.md }}>
          <Body>{t('withdraw.codeBody')}</Body>
          <Text
            style={{ fontSize: 36, fontWeight: '700', letterSpacing: 4, color: colors.text }}
            testID="withdrawal-code"
          >
            {`${code.slice(0, 4)} ${code.slice(4)}`}
          </Text>
          {qr ? <QRCode value={qr} size={200} /> : null}
          <Body muted>{t('withdraw.codeUntil', { time: time(op.code_expires_at) })}</Body>
          <Notice>{t('withdraw.codeOnce')}</Notice>
        </View>
      ) : null}
      {waiting && !code ? <Notice>{t('withdraw.codeLost')}</Notice> : null}
      {op.status === 'ACCEPTED' ? <Notice>{t('withdraw.acceptedBody')}</Notice> : null}
      {op.funds_reserved && op.status === 'DISPUTED' ? (
        <Notice>{t('withdraw.disputed', { reference: op.dispute?.reference ?? '—' })}</Notice>
      ) : null}
      {op.status_reason === 'CODE_ATTEMPTS' ? <Notice>{t('withdraw.codeAttempts')}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {CANCELLABLE.includes(op.status) ? (
        <Button
          label={t('withdraw.cancel')}
          onPress={() => void cancel()}
          disabled={busy}
          variant="danger"
          testID="withdraw-cancel"
        />
      ) : null}
      {HANDED_OVER.includes(op.status) && !op.dispute ? (
        reporting ? (
          <>
            <Field
              label={t('withdraw.reportNote')}
              value={note}
              onChangeText={setNote}
              multiline
              testID="report-note"
            />
            <Button
              label={t('withdraw.reportSend')}
              onPress={() => void report()}
              disabled={busy || note.trim().length < 3}
              variant="danger"
              testID="report-send"
            />
          </>
        ) : (
          <Button
            label={t('withdraw.notReceived')}
            onPress={() => setReporting(true)}
            variant="secondary"
            testID="not-received"
          />
        )
      ) : null}
      <Button
        label={t('support.askAbout')}
        onPress={() =>
          router.push({
            pathname: '/support/new',
            params: { kind: 'CASH_WITHDRAWAL', id: op.cash_operation_id },
          })
        }
        variant="secondary"
        testID="ask-support"
      />
      <Button
        label={t('common.refresh')}
        onPress={() => void act(() => Promise.resolve())}
        disabled={busy}
        variant="secondary"
        testID="withdraw-refresh"
      />
      <Button
        label={t('status.home')}
        onPress={() => router.replace('/home')}
        variant="secondary"
      />
    </>
  );
}

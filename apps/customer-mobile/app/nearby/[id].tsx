import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import type { ProximitySession } from '../../src/api/client';
import { formatMinor, parseAmountInput } from '@aurelius/ui/src/money';
import { useServices } from '../../src/services';
import { useSendFlow } from '../../src/state/send-flow';
import {
  Body,
  Button,
  Field,
  Heading,
  Loading,
  Notice,
  Row,
  Screen,
} from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';
import { space } from '@aurelius/ui/src/theme';

const POLL_MS = 2000;
const ACTIVE = ['WAITING', 'PAIRED', 'READY'];

/**
 * One proximity session (ADR-0020). Each side sees the other's identity as verified by the server,
 * then chooses Pay or Receive; the server keeps one direction. The payer continues to the usual
 * amount, review and PIN; the receiver confirms nothing. Both see the same payment reference.
 */
export default function NearbySession() {
  const { t } = useTranslation();
  const { api } = useServices();
  const { id, qr, ref } = useLocalSearchParams<{ id: string; qr?: string; ref?: string }>();
  // Kept in a ref: a new function each render would restart the polling on every render.
  const toText = useErrorText();
  const errorText = useRef(toText);
  errorText.current = toText;
  const [session, setSession] = useState<ProximitySession | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      api.proximitySession(id).then(
        (s) => {
          setSession(s);
          return s;
        },
        (e: unknown) => {
          setError(errorText.current(e));
          return null;
        },
      ),
    [api, id],
  );

  // Poll while the session is open, so each phone sees the other's moves.
  const status = session?.status;
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (status && !ACTIVE.includes(status)) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load, status]);

  return (
    <Screen title={t('nearby.title')}>
      {error && !session ? <Notice tone="error">{error}</Notice> : null}
      {session ? (
        <Content session={session} qr={qr} reference={ref} onChange={setSession} reload={load} />
      ) : error ? null : (
        <Loading />
      )}
    </Screen>
  );
}

function Content({
  session: s,
  qr,
  reference,
  onChange,
  reload,
}: {
  session: ProximitySession;
  qr: string | undefined;
  reference: string | undefined;
  onChange: (s: ProximitySession) => void;
  reload: () => Promise<unknown>;
}) {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const flow = useSendFlow();
  const errorText = useErrorText();
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const partnerName = s.partner?.display_name ?? '';

  const act = async (fn: () => Promise<ProximitySession | void>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await fn();
      if (next) onChange(next);
    } catch (e) {
      setError(errorText(e));
      void reload();
    } finally {
      setBusy(false);
    }
  };

  const choose = (role: 'PAY' | 'RECEIVE') =>
    act(async () => {
      let amountMinor: string | undefined;
      if (role === 'RECEIVE' && amount.trim()) {
        const parsed = parseAmountInput(amount, s.currency);
        if (!parsed) {
          setError(t('send.invalidAmount'));
          return;
        }
        amountMinor = parsed;
      }
      return api.chooseProximityRole(s.session_id, role, amountMinor);
    });

  const pay = () =>
    act(async () => {
      const lookup = await api.lookupProximity(s.session_id);
      flow.reset({
        lookup,
        ...(s.amount_minor ? { amountMinor: s.amount_minor } : {}),
        proximity: { session_id: s.session_id, amount_minor: s.amount_minor },
      });
      router.push('/send/amount');
    });

  const active = ACTIVE.includes(s.status);

  return (
    <>
      {s.status === 'WAITING' ? (
        <>
          <Heading>{t('nearby.waiting')}</Heading>
          {qr ? (
            <View style={{ alignItems: 'center', padding: space.md }} testID="nearby-qr">
              <QRCode value={qr} size={220} />
            </View>
          ) : null}
          {reference ? <Row label={t('nearby.referenceLabel')} value={reference} strong /> : null}
          <Body muted>{t('nearby.showThis')}</Body>
        </>
      ) : null}

      {s.partner ? (
        <>
          <Heading>{t('nearby.with')}</Heading>
          <Body>{partnerName}</Body>
          {s.partner.account_kind === 'BUSINESS' ? <Body muted>{t('nearby.business')}</Body> : null}
        </>
      ) : null}

      {s.status === 'PAIRED' ? (
        <>
          <Body muted>{t('nearby.checkPartner')}</Body>
          {s.partner?.role ? <Notice>{t(`nearby.partnerChose.${s.partner.role}`)}</Notice> : null}
          {s.me.role ? <Body muted>{t(`nearby.youChose.${s.me.role}`)}</Body> : null}
          <Heading>{t('nearby.choose')}</Heading>
          {s.me.account_kind === 'PERSONAL' ? (
            <Button
              label={t('nearby.iPay')}
              onPress={() => void choose('PAY')}
              disabled={busy}
              testID="nearby-pay-role"
            />
          ) : null}
          <Field
            label={`${t('nearby.askAmount')} (${s.currency})`}
            value={amount}
            onChangeText={setAmount}
            keyboardType="number-pad"
            testID="nearby-amount"
          />
          <Button
            label={t('nearby.iReceive')}
            onPress={() => void choose('RECEIVE')}
            variant="secondary"
            disabled={busy}
            testID="nearby-receive-role"
          />
        </>
      ) : null}

      {s.amount_minor && (s.status === 'READY' || s.status === 'COMPLETED') ? (
        <Row
          label={t('nearby.amountAsked')}
          value={formatMinor(s.amount_minor, s.currency, i18n.language)}
          strong
        />
      ) : null}

      {s.status === 'READY' && !s.order ? (
        s.direction === 'PAY' ? (
          <>
            <Body muted>{t('nearby.payNotice')}</Body>
            <Button
              label={t('nearby.payTo', { name: partnerName })}
              onPress={() => void pay()}
              disabled={busy}
              testID="nearby-pay"
            />
          </>
        ) : (
          <Notice>{t('nearby.waitPayment', { name: partnerName })}</Notice>
        )
      ) : null}

      {s.order ? (
        <>
          {s.order.status === 'COMPLETED' ? (
            <Notice>{t(`nearby.done.${s.direction ?? 'PAY'}`)}</Notice>
          ) : (
            <Notice>{t('nearby.inProgress')}</Notice>
          )}
          <Body muted>{t('nearby.orderRef', { id: s.order.order_id })}</Body>
          {s.direction === 'PAY' && s.order.status === 'COMPLETED' ? (
            <Button
              label={t('nearby.receipt')}
              onPress={() => router.push(`/receipt/${s.order!.order_id}`)}
              variant="secondary"
              testID="nearby-receipt"
            />
          ) : null}
        </>
      ) : null}

      {s.status === 'CANCELLED' || s.status === 'EXPIRED' ? (
        <>
          <Notice>{t(`nearby.ended.${s.status}`)}</Notice>
          <Button
            label={t('nearby.restart')}
            onPress={() => router.replace('/nearby')}
            testID="nearby-restart"
          />
        </>
      ) : null}

      {error ? <Notice tone="error">{error}</Notice> : null}

      {active && !s.order ? (
        <>
          <Button
            label={t('nearby.refresh')}
            onPress={() => void reload()}
            variant="secondary"
            testID="nearby-refresh"
          />
          <Button
            label={t('nearby.cancel')}
            onPress={() => void act(() => api.cancelProximity(s.session_id))}
            variant="secondary"
            disabled={busy}
            testID="nearby-cancel"
          />
        </>
      ) : null}
    </>
  );
}

import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { Body, Button, Field, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { formatMinor, parseAmountInput } from '@aurelius/ui/src/money';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Linking } from 'react-native';
import type { Account, OpenFundingMethod, TopupMethod, WalletTopup } from '../../src/api/client';
import { useServices } from '../../src/services';
import { useAccount } from '../../src/state/account';

const TOPUP_METHODS: readonly TopupMethod[] = ['MTN_MOMO', 'ORANGE_MONEY', 'CARD'];
const PHONE = /^\+[1-9][0-9]{7,14}$/;

/**
 * Top-up (ADR-0029, ADR-0030): the customer picks an open method and the amount (and, for mobile
 * money, the paying phone), reads the server's quote, then approves outside this app: on that
 * phone with the operator's PIN, or on the card acquirer's secure page. Card numbers are never
 * typed here. The account is credited only when the provider confirms the payment.
 */
export default function Topup() {
  const { t } = useTranslation();
  const account = useAccount();
  return (
    <Screen title={t('topup.title')}>
      <Body>{t('topup.body')}</Body>
      <StateView resource={account} emptyText={t('identity.pending')}>
        {(a) => <Methods account={a!} />}
      </StateView>
    </Screen>
  );
}

function Methods({ account }: { account: Account }) {
  const { t } = useTranslation();
  const { api } = useServices();
  const methods = useResource(
    () =>
      api
        .fundingMethods(account.country)
        .then((r) =>
          r.funding_methods.filter((m): m is OpenFundingMethod & { method: TopupMethod } =>
            TOPUP_METHODS.includes(m.method as TopupMethod),
          ),
        ),
    [api, account.country],
    (list) => list.length === 0,
  );
  return (
    <StateView resource={methods} emptyText={t('topup.noMethod')}>
      {(list) => <TopupForm account={account} methods={list} />}
    </StateView>
  );
}

function TopupForm({
  account,
  methods,
}: {
  account: Account;
  methods: (OpenFundingMethod & { method: TopupMethod })[];
}) {
  const { t, i18n } = useTranslation();
  const { api, random } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  // "Envoyer au Cameroun" opens this screen on the card (?method=CARD) when it is open.
  const wanted = useLocalSearchParams<{ method?: string }>().method;
  const [method, setMethod] = useState<TopupMethod>(
    methods.find((m) => m.method === wanted)?.method ?? methods[0]!.method,
  );
  const [text, setText] = useState('');
  const [phone, setPhone] = useState('');
  const [quote, setQuote] = useState<WalletTopup | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A retry of the same request keeps its key; any change is a new request.
  const keys = useRef<{ quote?: { key: string; sig: string }; start?: string }>({});
  const minor = parseAmountInput(text, account.currency);
  const cleanPhone = phone.replace(/[\s.-]/g, '');
  const card = method === 'CARD';
  const ready = !!minor && (card || PHONE.test(cleanPhone));
  const money = (m: string) => formatMinor(m, quote?.currency ?? account.currency, i18n.language);

  const run = async (step: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await step();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const ask = () =>
    run(async () => {
      if (!minor) return;
      const payerPhone = card ? null : cleanPhone;
      const sig = `${method}|${minor}|${payerPhone ?? ''}`;
      if (keys.current.quote?.sig !== sig) {
        keys.current.quote = { key: newIdempotencyKey(random), sig };
      }
      const q = await api.topupQuote(
        { accountId: account.id, method, amountMinor: minor, payerPhone },
        keys.current.quote.key,
      );
      delete keys.current.start;
      setQuote(q);
    });

  const start = () =>
    run(async () => {
      if (!quote) return;
      keys.current.start ??= newIdempotencyKey(random);
      const started = await api.startTopup(quote.wallet_topup_id, keys.current.start);
      // The card page opens outside the app; coming back never confirms anything.
      if (started.hosted_page_url) await Linking.openURL(started.hosted_page_url).catch(() => {});
      router.replace({ pathname: '/topup/[id]', params: { id: started.wallet_topup_id } });
    });

  if (quote) {
    return (
      <>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <Heading>{t(`topup.method.${quote.method}`)}</Heading>
        {quote.payer_phone ? <Row label={t('topup.phone')} value={quote.payer_phone} /> : null}
        <Row label={t('topup.credited')} value={money(quote.principal_minor)} />
        <Row label={t('topup.fee')} value={money(quote.fee_minor)} />
        <Row label={t('topup.taxes')} value={money(quote.tax_total_minor)} />
        <Row label={t('topup.total')} value={money(quote.total_minor)} strong />
        {quote.simulation ? <Notice>{t('topup.simulation')}</Notice> : null}
        <Body muted>{t(quote.method === 'CARD' ? 'topup.cardHint' : 'topup.approveHint')}</Body>
        <Button
          label={t('topup.start')}
          onPress={() => void start()}
          disabled={busy}
          testID="topup-start"
        />
        <Button
          label={t('common.back')}
          onPress={() => setQuote(null)}
          variant="secondary"
          disabled={busy}
        />
      </>
    );
  }

  return (
    <>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Heading>{t('topup.choose')}</Heading>
      {methods.map((m) => (
        <Button
          key={m.method}
          label={`${method === m.method ? '✓ ' : ''}${t(`topup.method.${m.method}`)}${
            m.simulation ? ` · ${t('topup.simulated')}` : ''
          }`}
          onPress={() => setMethod(m.method)}
          variant={method === m.method ? 'primary' : 'secondary'}
          testID={`topup-method-${m.method}`}
        />
      ))}
      <Field
        label={t('topup.amount')}
        value={text}
        onChangeText={setText}
        keyboardType="number-pad"
        testID="topup-amount"
      />
      {card ? (
        <Body muted>{t('topup.cardNotice')}</Body>
      ) : (
        <Field
          label={t('topup.phone')}
          value={phone}
          onChangeText={setPhone}
          keyboardType="phone-pad"
          placeholder="+237 6XX XX XX XX"
          testID="topup-phone"
        />
      )}
      <Button
        label={t('topup.quote')}
        onPress={() => void ask()}
        disabled={busy || !ready}
        testID="topup-quote"
      />
    </>
  );
}

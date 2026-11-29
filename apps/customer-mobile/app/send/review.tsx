import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMinor } from '@aurelius/ui/src/money';
import { useServices } from '../../src/services';
import { useSendFlow } from '../../src/state/send-flow';
import { Button, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

/** Review (spec ch. 7): recipient, amount, fee, each tax, total, quote expiry, then the PIN. */
export default function Review() {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const flow = useSendFlow();
  const errorText = useErrorText();
  const quote = flow.get().quote;
  const contribution = flow.get().contribution;
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  if (!quote) {
    return (
      <Screen title={t('send.reviewTitle')}>
        <Button label={t('common.back')} onPress={() => router.replace('/send')} />
      </Screen>
    );
  }
  const money = (m: string) => formatMinor(m, quote.currency, i18n.language);
  const seconds = Math.max(0, Math.floor((Date.parse(quote.expires_at) - now) / 1000));
  const expired = seconds === 0;

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const order = await api.createOrder(quote.quote_id, flow.get().keys.order!);
      flow.update({ order });
      router.push('/send/pin');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('send.reviewTitle')}>
      {contribution ? (
        <Notice>
          {t('groups.payingContribution', {
            group: contribution.group_name,
            round: contribution.round_no,
          })}
        </Notice>
      ) : null}
      <Heading>{t('send.recipient')}</Heading>
      <Row label={quote.recipient.display_name} value={quote.recipient.account_number_masked} />
      <Row label={t('send.principal')} value={money(quote.principal_minor)} />
      <Row label={t('send.fee')} value={money(quote.fee_minor)} />
      {quote.taxes.map((tax) => (
        <Row
          key={tax.tax_code}
          label={t('send.tax', { code: tax.tax_code })}
          value={money(tax.amount_minor)}
        />
      ))}
      <Row label={t('send.total')} value={money(quote.total_debit_minor)} strong />
      <Row label={t('send.credited')} value={money(quote.recipient_credit_minor)} />
      {quote.simulation ? <Notice>{t('send.fictionalPricing')}</Notice> : null}
      {expired ? (
        <Notice tone="error">{t('send.expired')}</Notice>
      ) : (
        <Notice>{t('send.expiresIn', { seconds })}</Notice>
      )}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {expired ? (
        <Button
          label={t('send.newQuote')}
          onPress={() =>
            contribution
              ? router.replace({
                  pathname: '/groups/[id]/schedule',
                  params: { id: contribution.group_id },
                })
              : router.replace('/send/amount')
          }
          testID="new-quote"
        />
      ) : (
        <Button
          label={t('send.confirm')}
          onPress={() => void confirm()}
          disabled={busy}
          testID="confirm"
        />
      )}
      <Button
        label={t('common.cancel')}
        onPress={() => router.replace('/home')}
        variant="secondary"
      />
    </Screen>
  );
}

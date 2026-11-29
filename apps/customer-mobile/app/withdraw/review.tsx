import { Button, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { formatMinor } from '@aurelius/ui/src/money';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useWithdrawFlow } from '../../src/state/withdraw-flow';

/**
 * Withdrawal, step 3: what the server computed. The total is reserved at confirmation and
 * debited only once the agent has handed the cash over.
 */
export default function WithdrawReview() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const quote = useWithdrawFlow().get().quote;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  if (!quote) {
    return (
      <Screen title={t('withdraw.reviewTitle')}>
        <Button label={t('common.back')} onPress={() => router.replace('/withdraw')} />
      </Screen>
    );
  }
  const money = (m: string) => formatMinor(m, quote.currency, i18n.language);
  const seconds = Math.max(0, Math.floor((Date.parse(quote.expires_at) - now) / 1000));
  return (
    <Screen title={t('withdraw.reviewTitle')}>
      <Heading>{`${quote.agent.point_name} · ${quote.agent.agent_name}`}</Heading>
      <Row label={t('withdraw.cashOut')} value={money(quote.cash_out_minor)} />
      <Row label={t('send.fee')} value={money(quote.fee_minor)} />
      {quote.taxes.map((tax) => (
        <Row
          key={tax.tax_code}
          label={t('send.tax', { code: tax.tax_code })}
          value={money(tax.amount_minor)}
        />
      ))}
      <Row label={t('withdraw.total')} value={money(quote.total_debit_minor)} strong />
      <Notice>{t('withdraw.reserveNotice')}</Notice>
      {quote.simulation ? <Notice>{t('send.fictionalPricing')}</Notice> : null}
      {seconds === 0 ? (
        <>
          <Notice tone="error">{t('send.expired')}</Notice>
          <Button
            label={t('send.newQuote')}
            onPress={() => router.replace('/withdraw/amount')}
            testID="new-quote"
          />
        </>
      ) : (
        <>
          <Notice>{t('send.expiresIn', { seconds })}</Notice>
          <Button
            label={t('withdraw.confirm')}
            onPress={() => router.push('/withdraw/pin')}
            testID="confirm"
          />
        </>
      )}
      <Button
        label={t('common.cancel')}
        onPress={() => router.replace('/home')}
        variant="secondary"
      />
    </Screen>
  );
}

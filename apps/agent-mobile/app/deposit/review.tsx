import { Body, Button, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { formatMinor } from '@aurelius/ui/src/money';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useCashFlow } from '../../src/state/cash-flow';

/**
 * Deposit, step 2: the server's quote. The operator checks the name with the customer, counts the
 * cash to receive, and only then confirms with its own PIN (TC-C07: never the customer's).
 */
export default function DepositReview() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const q = useCashFlow().get().quote;
  if (!q) {
    return (
      <Screen title={t('deposit.reviewTitle')}>
        <Button label={t('common.back')} onPress={() => router.replace('/deposit')} />
      </Screen>
    );
  }
  const money = (m: string) => formatMinor(m, q.currency, i18n.language);
  const time = new Date(q.expires_at).toLocaleTimeString(i18n.language, {
    hour: '2-digit',
    minute: '2-digit',
  });
  return (
    <Screen title={t('deposit.reviewTitle')}>
      <Heading testID="recipient-name">{q.recipient.display_name}</Heading>
      <Body muted>{q.recipient.account_number_masked}</Body>
      <Notice>{t('deposit.checkName')}</Notice>
      <Row label={t('deposit.credited')} value={money(q.recipient_credit_minor)} />
      <Row label={t('deposit.fee')} value={money(q.fee_minor)} />
      <Row label={t('deposit.taxes')} value={money(q.tax_total_minor)} />
      <Row label={t('deposit.cashIn')} value={money(q.cash_in_minor)} strong />
      <Row label={t('deposit.commission')} value={money(q.commission_minor)} />
      {q.simulation ? <Body muted>{t('deposit.fictional')}</Body> : null}
      <Body muted>{t('deposit.expires', { time })}</Body>
      <Button
        label={t('deposit.counted', { amount: money(q.cash_in_minor) })}
        onPress={() => router.push('/deposit/pin')}
        testID="cash-counted"
      />
      <Button
        label={t('common.cancel')}
        onPress={() => router.replace('/till')}
        variant="secondary"
      />
    </Screen>
  );
}

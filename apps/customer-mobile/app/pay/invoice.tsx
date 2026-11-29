import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { formatMinor } from '@aurelius/ui/src/money';
import { useSendFlow } from '../../src/state/send-flow';
import { Body, Button, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';

/**
 * A bill or a payment request, as any payer sees it (spec ch. 9): issuer, reference, label and
 * amounts, never the private details of the file. Paying goes through the usual quote and PIN.
 */
export default function Invoice() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const flow = useSendFlow();
  const invoice = flow.get().invoice;
  if (!invoice) {
    return (
      <Screen title={t('pay.invoiceTitle')}>
        <Button label={t('common.back')} onPress={() => router.replace('/pay')} />
      </Screen>
    );
  }
  const money = (m: string) => formatMinor(m, invoice.currency, i18n.language);
  const expired =
    invoice.status !== 'PAID' &&
    invoice.status !== 'CANCELLED' &&
    invoice.expires_at !== null &&
    Date.parse(invoice.expires_at) <= Date.now();
  const blocked =
    invoice.status === 'PAID' || invoice.status === 'CANCELLED'
      ? invoice.status
      : expired
        ? 'EXPIRED'
        : null;

  const pay = () => {
    flow.update({ amountMinor: invoice.remaining_minor });
    router.push('/send/amount');
  };

  return (
    <Screen title={t('pay.invoiceTitle')}>
      {invoice.simulation ? <Notice>{t('pay.simulatedBiller')}</Notice> : null}
      <Heading testID="invoice-issuer">{invoice.issuer.display_name}</Heading>
      <Body muted>
        {invoice.issuer.verification === 'BILLER_CONFIRMED'
          ? t('pay.verifiedByBiller')
          : t('pay.verifiedOrganization')}
      </Body>
      <Row label={t('pay.referenceLabel')} value={invoice.reference} />
      <Row label={t('pay.label')} value={invoice.label} />
      <Row label={t(`pay.category.${invoice.category}`)} value="" />
      <Row label={t('pay.amountDue')} value={money(invoice.amount_minor)} />
      {invoice.paid_minor !== '0' ? (
        <Row label={t('pay.paid')} value={money(invoice.paid_minor)} />
      ) : null}
      <Row label={t('pay.remaining')} value={money(invoice.remaining_minor)} strong />
      {invoice.due_date ? <Row label={t('pay.dueDate')} value={invoice.due_date} /> : null}
      <Body muted>
        {invoice.allow_partial ? t('pay.partialAllowed') : t('pay.partialNotAllowed')}
      </Body>
      <Body muted>{t('pay.privacy')}</Body>
      {blocked ? (
        <Notice tone="error">{t(`pay.notPayable.${blocked}`)}</Notice>
      ) : (
        <Button label={t('pay.payNow')} onPress={pay} testID="pay-invoice" />
      )}
      <Button label={t('common.back')} onPress={() => router.back()} variant="secondary" />
    </Screen>
  );
}

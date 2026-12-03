import { useLocalSearchParams, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { formatMinor } from '@aurelius/ui/src/money';
import { useServices } from '../../src/services';
import { Button, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';

/** Receipt (spec ch. 7): only a COMPLETED order gives a final receipt; otherwise it says so. */
export default function ReceiptScreen() {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const { orderId } = useLocalSearchParams<{ orderId: string }>();
  const receipt = useResource(() => api.receipt(orderId), [api, orderId]);
  return (
    <Screen title={t('receipt.title')}>
      <StateView resource={receipt}>
        {(r) => {
          const money = (m: string) => formatMinor(m, r.currency, i18n.language);
          return (
            <>
              <Heading>
                {r.receipt_type === 'FINAL'
                  ? t('receipt.final')
                  : t(`status.${r.status === 'AWAITING_REVIEW' ? 'PENDING' : 'FAILED'}`)}
              </Heading>
              {r.receipt_type !== 'FINAL' ? (
                <Notice tone="error">{t('receipt.notFinal')}</Notice>
              ) : null}
              <Row label={t('receipt.reference')} value={r.reference} />
              <Row
                label={t('receipt.date')}
                value={new Date(r.date).toLocaleString(i18n.language)}
              />
              <Row label={t('receipt.from')} value={r.payer.account_number_masked} />
              <Row
                label={t('receipt.to')}
                value={`${r.recipient.display_name} · ${r.recipient.account_number_masked}`}
              />
              <Row label={t('send.principal')} value={money(r.principal_minor)} />
              <Row label={t('send.fee')} value={money(r.fee_minor)} />
              {r.taxes.map((tax) => (
                <Row
                  key={tax.tax_code}
                  label={t('send.tax', { code: tax.tax_code })}
                  value={money(tax.amount_minor)}
                />
              ))}
              <Row label={t('send.total')} value={money(r.total_debit_minor)} strong />
              <Row label={t('send.credited')} value={money(r.recipient_credit_minor)} />
              {r.simulation ? <Notice>{t('send.fictionalPricing')}</Notice> : null}
              {r.receipt_type === 'FINAL' ? (
                <Button
                  label={t('problem.report')}
                  onPress={() => router.push(`/problem/${orderId}`)}
                  variant="secondary"
                  testID="report-problem"
                />
              ) : null}
              <Button
                label={t('support.askAbout')}
                onPress={() =>
                  router.push({
                    pathname: '/support/new',
                    params: { kind: 'PAYMENT', id: orderId },
                  })
                }
                variant="secondary"
                testID="ask-support"
              />
            </>
          );
        }}
      </StateView>
    </Screen>
  );
}

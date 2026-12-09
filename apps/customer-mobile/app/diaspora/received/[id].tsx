import { Body, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { formatMinor } from '@aurelius/ui/src/money';
import { StateView, useResource } from '@aurelius/ui/src/state';
import { useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useServices } from '../../../src/services';

/**
 * The beneficiary's receipt of a transfer from abroad (spec ch. 7 and 12): both currencies, the
 * partner's rate, the amount credited in FCFA, the date and the reference. The rate is the
 * partner's, as it declared it; the app computes nothing from it.
 */
export default function ReceivedReceipt() {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const id = useLocalSearchParams<{ id?: string }>().id ?? '';
  const transfer = useResource(() => api.inboundTransfer(id), [api, id]);
  return (
    <Screen title={t('diaspora.receiptTitle')}>
      <StateView resource={transfer}>
        {(x) => (
          <>
            <Heading testID="inbound-received">
              {`+${formatMinor(x.received_minor, x.currency, i18n.language)}`}
            </Heading>
            <Row
              label={t('diaspora.sender')}
              value={t('diaspora.from', { name: x.sender_name, country: x.sender_country })}
            />
            <Row
              label={t('diaspora.sent')}
              value={formatMinor(x.source_amount_minor, x.source_currency, i18n.language)}
            />
            <Row
              label={t('diaspora.rate')}
              value={t('diaspora.rateValue', {
                rate: x.fx_rate,
                source: x.source_currency,
                currency: x.currency,
              })}
            />
            <Row
              label={t('diaspora.credited')}
              value={formatMinor(x.received_minor, x.currency, i18n.language)}
              strong
            />
            <Row label={t('diaspora.purpose')} value={t(`diaspora.purposes.${x.purpose}`)} />
            <Row
              label={t('diaspora.date')}
              value={new Date(x.credited_at).toLocaleString(i18n.language)}
            />
            <Row label={t('diaspora.reference')} value={x.reference} />
            <Body muted>{t('diaspora.rateNotice')}</Body>
            {x.simulation ? <Notice>{t('diaspora.simulation')}</Notice> : null}
          </>
        )}
      </StateView>
    </Screen>
  );
}

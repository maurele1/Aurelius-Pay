import { Body, Button, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useSendFlow } from '../../src/state/send-flow';

/**
 * From abroad (diaspora plan step 5, spec ch. 9 and 12): what a customer living abroad, or a
 * relative of one, can do. Each action uses the ordinary flows, with their server quote, PIN and
 * receipt: topping up by card, sending to an AP account in Cameroon, paying a relative's bill
 * without access to their account, and the money received through a transfer partner.
 */
export default function Diaspora() {
  const { t } = useTranslation();
  const router = useRouter();
  const flow = useSendFlow();
  return (
    <Screen title={t('diaspora.title')}>
      <Body>{t('diaspora.body')}</Body>

      <Heading>{t('diaspora.sendTitle')}</Heading>
      <Body>{t('diaspora.sendBody')}</Body>
      <Button
        label={t('diaspora.topupCard')}
        onPress={() => router.push({ pathname: '/topup', params: { method: 'CARD' } })}
        variant="secondary"
        testID="diaspora-topup"
      />
      <Button
        label={t('diaspora.send')}
        onPress={() => {
          flow.reset();
          router.push('/send');
        }}
        testID="diaspora-send"
      />

      <Heading>{t('diaspora.billTitle')}</Heading>
      <Body>{t('diaspora.billBody')}</Body>
      <Button
        label={t('diaspora.payBill')}
        onPress={() => {
          flow.reset();
          router.push('/pay/bills');
        }}
        testID="diaspora-bill"
      />

      <Heading>{t('diaspora.receivedTitle')}</Heading>
      <Body>{t('diaspora.receivedBody')}</Body>
      <Button
        label={t('diaspora.received')}
        onPress={() => router.push('/diaspora/received')}
        variant="secondary"
        testID="diaspora-received"
      />
      <Notice>{t('diaspora.boundary')}</Notice>
    </Screen>
  );
}

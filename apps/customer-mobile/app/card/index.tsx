import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Text, View } from 'react-native';
import type { ApCard } from '../../src/api/client';
import { useServices } from '../../src/services';
import { cardClosed } from '../../src/state/ap-card';
import { useSendFlow } from '../../src/state/send-flow';
import { Body, Button, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';
import { colors, radius, space } from '@aurelius/ui/src/theme';

/**
 * Ma carte AP (guide "Intégrer la carte AP", ADR-0018): an entry point, not a new wallet. Pay
 * goes to the existing send and scan screens (lookup, quote, PIN); Receive shows the AP code.
 * The channels shown are those the server allows; the server refuses the others anyway.
 */
export default function Card() {
  const { t } = useTranslation();
  const { api } = useServices();
  const card = useResource(() => api.apCard(), [api]);
  return (
    <Screen title={t('card.title')}>
      {cardClosed(card) ? (
        <Notice>{t('card.closed')}</Notice>
      ) : (
        <StateView resource={card}>{(c) => <CardContent card={c} />}</StateView>
      )}
    </Screen>
  );
}

function CardContent({ card }: { card: ApCard }) {
  const { t } = useTranslation();
  const router = useRouter();
  const flow = useSendFlow();
  const personal = card.receive_accounts.find((a) => a.kind === 'PERSONAL');
  return (
    <>
      <View
        style={{
          backgroundColor: colors.primary,
          borderRadius: radius,
          padding: space.lg,
          gap: space.sm,
        }}
        accessibilityLabel={t('card.title')}
        testID="ap-card"
      >
        <Text style={{ color: colors.onPrimary, fontWeight: '700', letterSpacing: 2 }}>
          {t('card.brand')}
        </Text>
        {personal ? (
          <Text style={{ color: colors.onPrimary, fontSize: 18 }} selectable testID="card-code">
            {personal.ap_code_display}
          </Text>
        ) : null}
      </View>
      <Heading>{t('card.pay')}</Heading>
      <Button
        label={t('card.payById')}
        onPress={() => {
          flow.reset();
          router.push('/send');
        }}
        testID="card-pay-id"
      />
      <Button
        label={t('card.scan')}
        onPress={() => {
          flow.reset();
          router.push('/pay/scan');
        }}
        variant="secondary"
        testID="card-scan"
      />
      {card.channels.proximity || card.channels.proximity_ble ? (
        <Button
          label={t('card.nearby')}
          // QR rendezvous works on every phone; Bluetooth comes later behind its own flag.
          onPress={() => router.push(card.channels.proximity ? '/nearby' : '/coming-soon')}
          variant="secondary"
          testID="card-nearby"
        />
      ) : null}
      <Body muted>{t('card.payNotice')}</Body>
      {card.channels.payment_requests ? (
        <Button
          label={t('requests.mine')}
          onPress={() => router.push('/requests')}
          variant="secondary"
          testID="card-requests"
        />
      ) : null}
      <Heading>{t('card.receive')}</Heading>
      <Button
        label={t('card.receive')}
        onPress={() => router.push('/card/receive')}
        variant="secondary"
        testID="card-receive"
      />
    </>
  );
}

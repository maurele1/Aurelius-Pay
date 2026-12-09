import { Body, Screen } from '@aurelius/ui/src/components';
import { formatMinor } from '@aurelius/ui/src/money';
import { StateView, useResource } from '@aurelius/ui/src/state';
import { colors, radius, space } from '@aurelius/ui/src/theme';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Pressable, Text, View } from 'react-native';
import { useServices } from '../../../src/services';

/** Money received from abroad through a transfer partner (ADR-0031), newest first. */
export default function Received() {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const list = useResource(
    async () => (await api.inboundTransfers()).inbound_transfers,
    [api],
    (l) => l.length === 0,
  );
  return (
    <Screen title={t('diaspora.receivedTitle')}>
      <StateView resource={list} emptyText={t('diaspora.noneReceived')}>
        {(items) => (
          <View style={{ gap: space.sm }}>
            {items.map((x) => (
              <Pressable
                key={x.inbound_transfer_id}
                accessibilityRole="button"
                onPress={() =>
                  router.push({
                    pathname: '/diaspora/received/[id]',
                    params: { id: x.inbound_transfer_id },
                  })
                }
                testID={`inbound-${x.inbound_transfer_id}`}
              >
                <View
                  style={{
                    backgroundColor: colors.surface,
                    borderRadius: radius,
                    padding: space.md,
                    gap: space.xs,
                  }}
                >
                  <Text style={{ color: colors.text, fontWeight: '600' }}>
                    {t('diaspora.from', { name: x.sender_name, country: x.sender_country })}
                  </Text>
                  <Text style={{ color: colors.success, fontWeight: '600' }}>
                    {`+${formatMinor(x.received_minor, x.currency, i18n.language)}`}
                  </Text>
                  <Body muted>{new Date(x.credited_at).toLocaleString(i18n.language)}</Body>
                </View>
              </Pressable>
            ))}
          </View>
        )}
      </StateView>
    </Screen>
  );
}

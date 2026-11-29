import { Body, Button, Heading, Screen } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';
import { colors, radius, space } from '@aurelius/ui/src/theme';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Pressable, Text, View } from 'react-native';
import { useServices } from '../src/services';

interface PointChoice {
  pointId: string;
  agentName: string;
  name: string;
  city: string;
}

/**
 * The agent points this person may serve: the active locations offering CASH of its
 * organizations (a cashier sees its own point only). The server checks the rights again when the
 * till opens.
 */
export default function Points() {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const points = useResource(
    async () => {
      const { organizations } = await api.organizations();
      const out: PointChoice[] = [];
      for (const org of organizations.filter((o) => o.status === 'ACTIVE')) {
        const { locations } = await api.locations(org.organization_id);
        for (const l of locations) {
          if (l.status !== 'ACTIVE' || !l.services.includes('CASH')) continue;
          out.push({
            pointId: l.location_id,
            agentName: org.trade_name ?? org.legal_name,
            name: l.name,
            city: l.city,
          });
        }
      }
      return out;
    },
    [api],
    (list) => list.length === 0,
  );

  return (
    <Screen title={t('points.title')}>
      <Body muted>{t('points.body')}</Body>
      <StateView resource={points} emptyText={t('points.empty')}>
        {(list) => (
          <View style={{ gap: space.sm }}>
            {list.map((p) => (
              <Pressable
                key={p.pointId}
                accessibilityRole="button"
                testID={`point-${p.pointId}`}
                onPress={() =>
                  router.push({
                    pathname: '/open-till',
                    params: { pointId: p.pointId, name: p.name },
                  })
                }
                style={{ backgroundColor: colors.surface, borderRadius: radius, padding: space.md }}
              >
                <Heading>{p.name}</Heading>
                <Text style={{ color: colors.muted }}>{`${p.agentName} · ${p.city}`}</Text>
              </Pressable>
            ))}
          </View>
        )}
      </StateView>
      <Button
        label={t('common.logout')}
        variant="danger"
        onPress={() => {
          void api
            .logout()
            .catch(() => undefined)
            .finally(() => router.replace('/welcome'));
        }}
        testID="logout"
      />
    </Screen>
  );
}

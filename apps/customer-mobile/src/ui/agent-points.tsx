import { Button, Field, Heading } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';
import { colors, radius, space } from '@aurelius/ui/src/theme';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, Text, View } from 'react-native';
import type { AgentPoint } from '../api/client';
import { useServices } from '../services';

/** Agent points serving now (spec ch. 11), with an optional city filter. */
export function AgentPoints({
  service,
  onChoose,
}: {
  service: 'CASH_DEPOSIT' | 'CASH_WITHDRAWAL';
  onChoose?: (point: AgentPoint) => void;
}) {
  const { t } = useTranslation();
  const { api } = useServices();
  const [city, setCity] = useState('');
  const [query, setQuery] = useState<string | undefined>(undefined);
  const points = useResource(
    async () =>
      (await api.agentPoints(query)).agent_points.filter((p) => p.services.includes(service)),
    [api, query, service],
    (list) => list.length === 0,
  );
  return (
    <>
      <Field label={t('agents.city')} value={city} onChangeText={setCity} testID="agent-city" />
      <Button
        label={t('agents.search')}
        onPress={() => setQuery(city.trim().length >= 2 ? city.trim() : undefined)}
        variant="secondary"
        testID="agent-search"
      />
      <StateView resource={points} emptyText={t('agents.none')}>
        {(list) => (
          <View style={{ gap: space.sm }}>
            {list.map((p) => {
              const content = (
                <>
                  <Heading>{p.name}</Heading>
                  <Text style={{ color: colors.muted }}>
                    {`${p.agent_name} · ${p.address}, ${p.city}`}
                  </Text>
                  {p.opening_hours ? (
                    <Text style={{ color: colors.muted }}>{p.opening_hours}</Text>
                  ) : null}
                </>
              );
              const style = {
                backgroundColor: colors.surface,
                borderRadius: radius,
                padding: space.md,
              };
              return onChoose ? (
                <Pressable
                  key={p.agent_point_id}
                  accessibilityRole="button"
                  onPress={() => onChoose(p)}
                  testID={`agent-point-${p.agent_point_id}`}
                  style={style}
                >
                  {content}
                </Pressable>
              ) : (
                <View key={p.agent_point_id} style={style}>
                  {content}
                </View>
              );
            })}
          </View>
        )}
      </StateView>
    </>
  );
}

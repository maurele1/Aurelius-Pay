import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useServices } from '../../src/services';
import { Body, Button, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';

/** My tontines and the invitations I received (spec ch. 10). */
export default function Groups() {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const groups = useResource(
    async () => (await api.groups()).groups,
    [api],
    (g) => g.length === 0,
  );
  return (
    <Screen title={t('groups.title')}>
      <Notice>{t('groups.directMode')}</Notice>
      <StateView resource={groups} emptyText={t('groups.none')}>
        {(list) => (
          <View style={{ gap: 8 }}>
            {list.map((g) => (
              <View key={g.group_id} style={{ gap: 4 }}>
                <Button
                  label={g.name}
                  variant="secondary"
                  onPress={() =>
                    router.push({ pathname: '/groups/[id]', params: { id: g.group_id } })
                  }
                  testID={`group-${g.group_id}`}
                />
                <Body muted>
                  {g.my_membership.status === 'INVITED'
                    ? t('groups.invitedBadge')
                    : t(`groups.status.${g.status}`)}
                </Body>
              </View>
            ))}
          </View>
        )}
      </StateView>
      <Button
        label={t('groups.create')}
        onPress={() => router.push('/groups/new')}
        testID="group-create"
      />
    </Screen>
  );
}

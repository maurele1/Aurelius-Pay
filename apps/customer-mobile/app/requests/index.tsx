import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { formatMinor } from '@aurelius/ui/src/money';
import { useServices } from '../../src/services';
import { requestStatusKey } from '../../src/ui/request-status';
import { Button, Screen } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';
import { space } from '@aurelius/ui/src/theme';

/** Payment requests (ADR-0019): those to answer, and those I made. Nothing here debits. */
export default function Requests() {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const [box, setBox] = useState<'incoming' | 'outgoing'>('incoming');
  const list = useResource(
    async () => (await api.paymentRequests(box)).requests,
    [api, box],
    (r) => r.length === 0,
  );
  return (
    <Screen title={t('requests.title')}>
      <View style={{ flexDirection: 'row', gap: space.sm }}>
        {(['incoming', 'outgoing'] as const).map((b) => (
          <Button
            key={b}
            label={b === box ? `✓ ${t(`requests.${b}`)}` : t(`requests.${b}`)}
            variant={b === box ? 'primary' : 'secondary'}
            onPress={() => setBox(b)}
            testID={`requests-${b}`}
          />
        ))}
      </View>
      <StateView resource={list} emptyText={t('requests.empty')}>
        {(items) => (
          <View style={{ gap: space.sm }}>
            {items.map((r) => {
              const who = r.direction === 'INCOMING' ? r.payee.display_name : r.payer.display_name;
              return (
                <Button
                  key={r.request_id}
                  label={`${who} · ${formatMinor(r.amount_minor, r.currency, i18n.language)} · ${t(requestStatusKey(r.status))}`}
                  variant="secondary"
                  onPress={() =>
                    router.push({ pathname: '/requests/[id]', params: { id: r.request_id } })
                  }
                  testID={`request-${r.request_id}`}
                />
              );
            })}
          </View>
        )}
      </StateView>
      <Button
        label={t('requests.new')}
        onPress={() => router.push('/requests/new')}
        variant="secondary"
        testID="requests-new"
      />
    </Screen>
  );
}

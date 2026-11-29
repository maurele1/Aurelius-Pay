import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useServices } from '../../src/services';
import { Body, Button, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';

/** Devices (spec ch. 3, 6): the customer's passkeys and their sessions; the last one stays. */
export default function Devices() {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const errorText = useErrorText();
  const [error, setError] = useState<string | null>(null);
  const devices = useResource(
    async () => (await api.devices()).devices,
    [api],
    (d) => d.length === 0,
  );
  const revoke = async (id: string) => {
    setError(null);
    try {
      await api.revokeDevice(id);
      devices.reload();
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <Screen title={t('account.devices')}>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <StateView resource={devices}>
        {(list) => (
          <View style={{ gap: 12 }}>
            {list.map((d) => (
              <View key={d.id} style={{ gap: 4 }}>
                <Heading>{d.current ? t('account.thisDevice') : (d.device_name ?? '—')}</Heading>
                <Body muted>{t('account.sessions', { count: d.active_sessions })}</Body>
                {d.last_used_at ? (
                  <Body muted>{new Date(d.last_used_at).toLocaleString(i18n.language)}</Body>
                ) : null}
                {!d.current && list.length > 1 ? (
                  <Button
                    label={t('account.revoke')}
                    onPress={() => void revoke(d.id)}
                    variant="secondary"
                  />
                ) : null}
              </View>
            ))}
          </View>
        )}
      </StateView>
    </Screen>
  );
}

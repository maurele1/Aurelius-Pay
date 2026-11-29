import { useRouter } from 'expo-router';
import { usePreventScreenCapture } from 'expo-screen-capture';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Text, View } from 'react-native';
import { useServices } from '../../src/services';
import { Body, Button, Screen } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';

/** Recovery method (spec ch. 5 step 6): 10 single-use codes, shown once. */
export default function BackupCodes() {
  usePreventScreenCapture();
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  // One request per visit: a re-render must not replace the codes the customer is writing down.
  const pending = useRef<Promise<{ backup_codes: string[] }> | null>(null);
  const codes = useResource(
    () =>
      (pending.current ??= api.backupCodes().catch((e: unknown) => {
        pending.current = null; // a failed request may be tried again
        throw e;
      })),
    [api],
  );

  return (
    <Screen title={t('backup.title')}>
      <Body>{t('backup.body')}</Body>
      <StateView resource={codes}>
        {(data) => (
          <View style={{ gap: 4 }} testID="backup-codes">
            {data.backup_codes.map((c) => (
              <Text key={c} style={{ fontFamily: 'monospace', fontSize: 18 }} selectable>
                {c}
              </Text>
            ))}
            <Button label={t('backup.done')} onPress={() => router.replace('/signup/done')} />
          </View>
        )}
      </StateView>
    </Screen>
  );
}

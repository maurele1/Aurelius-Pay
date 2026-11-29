import { CameraView, useCameraPermissions } from 'expo-camera';
import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { parsePayUri } from '../../src/lib/qr';
import { useOpenPayTarget } from '../../src/state/pay-target';
import { Button, Loading, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

/** Scan: an AURELIUS PAY code only (account, merchant location or payment request). No debit. */
export default function PayScan() {
  const { t } = useTranslation();
  const router = useRouter();
  const open = useOpenPayTarget();
  const errorText = useErrorText();
  const [permission, request] = useCameraPermissions();
  const [error, setError] = useState<string | null>(null);
  const done = useRef(false);

  if (!permission) return <Loading />;
  if (!permission.granted) {
    return (
      <Screen title={t('pay.scan')}>
        <Notice tone="error">{t('send.cameraDenied')}</Notice>
        {permission.canAskAgain ? (
          <Button label={t('common.retry')} onPress={() => void request()} />
        ) : null}
        <Button label={t('common.back')} onPress={() => router.back()} variant="secondary" />
      </Screen>
    );
  }
  return (
    <Screen title={t('pay.scan')}>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <View style={{ height: 320, overflow: 'hidden', borderRadius: 12 }}>
        <CameraView
          style={{ flex: 1 }}
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={({ data }) => {
            if (done.current) return;
            const target = parsePayUri(data);
            if (!target) {
              setError(t('send.scanInvalid'));
              return;
            }
            done.current = true;
            open(target).catch((e: unknown) => {
              done.current = false;
              setError(errorText(e));
            });
          }}
        />
      </View>
    </Screen>
  );
}

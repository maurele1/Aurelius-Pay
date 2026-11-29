import { CameraView, useCameraPermissions } from 'expo-camera';
import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { parseReceiveQr } from '../../src/lib/qr';
import { useSendFlow } from '../../src/state/send-flow';
import { Button, Loading, Notice, Screen } from '@aurelius/ui/src/components';

/** QR scan: accepts only an AURELIUS PAY receive code; the number then goes through the lookup. */
export default function Scan() {
  const { t } = useTranslation();
  const router = useRouter();
  const flow = useSendFlow();
  const [permission, request] = useCameraPermissions();
  const [invalid, setInvalid] = useState(false);
  const done = useRef(false);

  if (!permission) return <Loading />;
  if (!permission.granted) {
    return (
      <Screen title={t('send.scanTitle')}>
        <Notice tone="error">{t('send.cameraDenied')}</Notice>
        {permission.canAskAgain ? (
          <Button label={t('common.retry')} onPress={() => void request()} />
        ) : null}
        <Button label={t('common.back')} onPress={() => router.back()} variant="secondary" />
      </Screen>
    );
  }
  return (
    <Screen title={t('send.scanTitle')}>
      {invalid ? <Notice tone="error">{t('send.scanInvalid')}</Notice> : null}
      <View style={{ height: 320, overflow: 'hidden', borderRadius: 12 }}>
        <CameraView
          style={{ flex: 1 }}
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={({ data }) => {
            if (done.current) return;
            const acct = parseReceiveQr(data);
            if (!acct) {
              setInvalid(true);
              return;
            }
            done.current = true;
            flow.reset({ accountNumber: acct });
            router.back();
          }}
        />
      </View>
    </Screen>
  );
}

import { CameraView, useCameraPermissions } from 'expo-camera';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { parseMeetQr } from '../../src/lib/qr';
import { useServices } from '../../src/services';
import { Button, Loading, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

/**
 * Scans a rendezvous QR (ADR-0020). Only our exact, versioned format is accepted; the reference
 * then goes to the server under this person's own session. A refused camera leaves the typed
 * reference, the AP code and favorites.
 */
export default function NearbyScan() {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const { accountId } = useLocalSearchParams<{ accountId?: string }>();
  const [permission, request] = useCameraPermissions();
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  if (!permission) return <Loading />;
  if (!permission.granted) {
    return (
      <Screen title={t('nearby.scan')}>
        <Notice tone="error">{t('nearby.cameraDenied')}</Notice>
        {permission.canAskAgain ? (
          <Button label={t('common.retry')} onPress={() => void request()} />
        ) : null}
        <Button label={t('common.back')} onPress={() => router.back()} variant="secondary" />
      </Screen>
    );
  }
  return (
    <Screen title={t('nearby.scan')}>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <View style={{ height: 320, overflow: 'hidden', borderRadius: 12 }}>
        <CameraView
          style={{ flex: 1 }}
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={({ data }) => {
            if (busy.current) return;
            const ref = parseMeetQr(data);
            if (!ref) {
              setError(t('nearby.scanInvalid'));
              return;
            }
            busy.current = true;
            api.joinProximity(ref, accountId || undefined).then(
              (s) => router.replace({ pathname: '/nearby/[id]', params: { id: s.session_id } }),
              (e: unknown) => {
                busy.current = false;
                setError(errorText(e));
              },
            );
          }}
        />
      </View>
    </Screen>
  );
}

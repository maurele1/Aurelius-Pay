import { Button, Loading, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { parseWithdrawalQr } from '../../src/lib/withdrawal-qr';
import { useServices } from '../../src/services';

/** Scans the customer's withdrawal QR: the same as typing its code, checked by the server. */
export default function WithdrawalScan() {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [permission, request] = useCameraPermissions();
  const [error, setError] = useState<string | null>(null);
  // One scan at a time: after a refusal the camera waits for "scan again", so a code is never
  // presented in a loop (each wrong code counts as an attempt).
  const busy = useRef(false);
  const [stopped, setStopped] = useState(false);

  const scanned = async (data: string) => {
    if (busy.current) return;
    const qr = parseWithdrawalQr(data);
    busy.current = true;
    setStopped(true);
    if (!qr) {
      setError(t('withdrawal.scanInvalid'));
      return;
    }
    try {
      const { tills } = await api.myTills('OPEN');
      if (!tills[0]) throw new Error('no open till');
      await api.accept(qr.operationId, tills[0].till_id, qr.code);
      router.replace({ pathname: '/operation/[id]', params: { id: qr.operationId } });
    } catch (e) {
      setError(errorText(e));
    }
  };

  if (!permission) return <Loading />;
  if (!permission.granted) {
    return (
      <Screen title={t('withdrawal.scanTitle')}>
        <Notice tone="error">{t('withdrawal.cameraDenied')}</Notice>
        {permission.canAskAgain ? (
          <Button label={t('common.retry')} onPress={() => void request()} />
        ) : null}
        <Button label={t('common.back')} onPress={() => router.back()} variant="secondary" />
      </Screen>
    );
  }
  return (
    <Screen title={t('withdrawal.scanTitle')}>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {stopped ? (
        <Button
          label={t('withdrawal.scanAgain')}
          onPress={() => {
            setError(null);
            setStopped(false);
            busy.current = false;
          }}
          variant="secondary"
        />
      ) : null}
      <View style={{ height: 320, overflow: 'hidden', borderRadius: 12 }}>
        <CameraView
          style={{ flex: 1 }}
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={({ data }) => void scanned(data)}
        />
      </View>
    </Screen>
  );
}

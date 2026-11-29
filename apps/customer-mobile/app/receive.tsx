import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { formatAccountNumber } from '@aurelius/ui/src/account-number';
import { receiveQrPayload } from '../src/lib/qr';
import { useAccount } from '../src/state/account';
import { Body, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView } from '@aurelius/ui/src/state';

/** Receive (spec ch. 3): account number, receive QR, bank details only when really available. */
export default function Receive() {
  const { t } = useTranslation();
  const account = useAccount();
  return (
    <Screen title={t('receive.title')}>
      <Body>{t('receive.body')}</Body>
      <StateView resource={account} emptyText={t('identity.pending')}>
        {(a) =>
          a!.account_number ? (
            <>
              <Heading>{t('receive.number')}</Heading>
              <Body>{formatAccountNumber(a!.account_number)}</Body>
              <View style={{ alignItems: 'center', padding: 16 }} testID="receive-qr">
                <QRCode value={receiveQrPayload(a!.account_number)} size={220} />
              </View>
              <Notice>{t('receive.bankDetails')}</Notice>
            </>
          ) : (
            <Notice>{t('identity.pending')}</Notice>
          )
        }
      </StateView>
    </Screen>
  );
}

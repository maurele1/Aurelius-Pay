import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Share, Text, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import type { ApCard, ApReceiveAccount } from '../../src/api/client';
import { receiveQrPayload } from '../../src/lib/qr';
import { useServices } from '../../src/services';
import { cardClosed } from '../../src/state/ap-card';
import { Body, Button, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';
import { colors, space } from '@aurelius/ui/src/theme';

const KNOWN_STATUS = [
  'ACTIVE',
  'RESTRICTED',
  'SUSPENDED',
  'CLOSURE_REQUESTED',
  'CLOSED',
  'VERIFICATION_PENDING',
];

/**
 * Recevoir (ADR-0018): the AP code of the chosen account, the name a payer will see, its real
 * status, the receive QR and a share action. The personal account and each business are clearly
 * separated: the code shown is the account that will be credited. Receiving needs no PIN.
 */
export default function CardReceive() {
  const { t } = useTranslation();
  const { api } = useServices();
  const card = useResource(() => api.apCard(), [api]);
  return (
    <Screen title={t('card.receive')}>
      {cardClosed(card) ? (
        <Notice>{t('card.closed')}</Notice>
      ) : (
        <StateView resource={card}>{(c) => <ReceiveContent card={c} />}</StateView>
      )}
    </Screen>
  );
}

function ReceiveContent({ card }: { card: ApCard }) {
  const { t } = useTranslation();
  const [chosen, setChosen] = useState(card.receive_accounts[0]?.account_id);
  const account = card.receive_accounts.find((a) => a.account_id === chosen);
  const label = (a: ApReceiveAccount) =>
    a.kind === 'PERSONAL' ? t('card.personal') : t('card.business', { name: a.display_name });

  return (
    <>
      {card.receive_accounts.length > 1 ? (
        <>
          <Heading>{t('card.receiveAs')}</Heading>
          <View style={{ gap: space.sm }}>
            {card.receive_accounts.map((a) => (
              <Button
                key={a.account_id}
                // The selected account is also named in words, never by color alone.
                label={a.account_id === chosen ? `✓ ${label(a)}` : label(a)}
                variant={a.account_id === chosen ? 'primary' : 'secondary'}
                onPress={() => setChosen(a.account_id)}
                testID={`receive-as-${a.kind}-${a.account_id}`}
              />
            ))}
          </View>
        </>
      ) : null}
      {account && card.channels.payment_requests && account.can_receive ? (
        <RequestButton accountId={account.account_id} />
      ) : null}
      {account ? (
        <AccountCode account={account} qr={card.channels.qr_receive} label={label(account)} />
      ) : null}
    </>
  );
}

function RequestButton({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const router = useRouter();
  return (
    <Button
      label={t('requests.new')}
      onPress={() => router.push({ pathname: '/requests/new', params: { accountId } })}
      testID="receive-request"
    />
  );
}

function AccountCode({
  account,
  qr,
  label,
}: {
  account: ApReceiveAccount;
  qr: boolean;
  label: string;
}) {
  const { t } = useTranslation();
  const status = t(
    `card.statusValue.${KNOWN_STATUS.includes(account.status) ? account.status : 'OTHER'}`,
  );
  return (
    <>
      <Heading>{t('card.myCode')}</Heading>
      <Body>{label}</Body>
      <Text
        style={{ fontSize: 22, fontWeight: '700', color: colors.text }}
        selectable
        testID="receive-code"
      >
        {account.ap_code_display}
      </Text>
      <Body muted>{t('card.copyHint')}</Body>
      <Body>{t('card.nameSeen', { name: account.display_name })}</Body>
      <Body>{t('card.status', { status })}</Body>
      {!account.can_receive ? (
        <Notice tone="error">{t('card.cannotReceive')}</Notice>
      ) : qr ? (
        <View style={{ alignItems: 'center', padding: space.md }} testID="receive-card-qr">
          <QRCode value={receiveQrPayload(account.ap_code)} size={220} />
        </View>
      ) : (
        <Notice>{t('card.qrOff')}</Notice>
      )}
      {account.can_receive ? (
        <Button
          label={t('card.share')}
          onPress={() =>
            void Share.share({
              // Public data only: the name a payer sees and the code. No balance, no secret.
              message: t('card.shareText', {
                name: account.display_name,
                code: account.ap_code_display,
              }),
            })
          }
          variant="secondary"
          testID="receive-share"
        />
      ) : null}
      <Notice>{t('card.codeNotice')}</Notice>
      <Body muted>{t('card.noPin')}</Body>
      {account.kind === 'BUSINESS' ? <Body muted>{t('card.poster')}</Body> : null}
    </>
  );
}

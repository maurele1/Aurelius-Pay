import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ApCard } from '../../src/api/client';
import { MEET_REFERENCE } from '../../src/lib/qr';
import { useServices } from '../../src/services';
import { Body, Button, Field, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';

/**
 * "Nearby" (ADR-0020): one person shows a rendezvous QR, the other scans it (or types its
 * reference). The server pairs the two and shows each the other; nothing is debited here. When the
 * camera is refused or slow, the AP code and favorites stay one tap away.
 */
export default function Nearby() {
  const { t } = useTranslation();
  const { api } = useServices();
  const card = useResource(() => api.apCard(), [api]);
  return (
    <Screen title={t('nearby.title')}>
      <StateView resource={card}>{(c) => <Start card={c} />}</StateView>
    </Screen>
  );
}

function Start({ card }: { card: ApCard }) {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const accounts = card.receive_accounts.filter((a) => a.can_receive);
  const [accountId, setAccountId] = useState(accounts[0]?.account_id);
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!card.channels.proximity) return <Notice>{t('nearby.unavailable')}</Notice>;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const show = () =>
    run(async () => {
      const s = await api.openProximity(accountId);
      router.push({
        pathname: '/nearby/[id]',
        params: { id: s.session_id, qr: s.qr_payload ?? '', ref: s.reference },
      });
    });

  const join = () =>
    run(async () => {
      const ref = reference.replace(/\s+/g, '').toUpperCase();
      if (!MEET_REFERENCE.test(ref)) {
        setError(t('nearby.scanInvalid'));
        return;
      }
      const s = await api.joinProximity(ref, accountId);
      router.push({ pathname: '/nearby/[id]', params: { id: s.session_id } });
    });

  return (
    <>
      <Body muted>{t('nearby.intro')}</Body>
      {accounts.length > 1 ? (
        <>
          <Heading>{t('card.receiveAs')}</Heading>
          {accounts.map((a) => (
            <Button
              key={a.account_id}
              label={
                a.kind === 'BUSINESS'
                  ? t('card.business', { name: a.display_name })
                  : t('card.personal')
              }
              onPress={() => setAccountId(a.account_id)}
              variant={a.account_id === accountId ? 'primary' : 'secondary'}
              testID={`nearby-account-${a.account_id}`}
            />
          ))}
        </>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {card.channels.proximity_ble ? (
        <Button
          label={t('nearby.radio')}
          onPress={() =>
            router.push({ pathname: '/nearby/radio', params: { accountId: accountId ?? '' } })
          }
          disabled={busy}
          testID="nearby-radio"
        />
      ) : null}
      <Button
        label={t('nearby.show')}
        onPress={() => void show()}
        disabled={busy}
        testID="nearby-show"
      />
      <Button
        label={t('nearby.scan')}
        onPress={() =>
          router.push({ pathname: '/nearby/scan', params: { accountId: accountId ?? '' } })
        }
        variant="secondary"
        disabled={busy}
        testID="nearby-scan"
      />
      <Field
        label={t('nearby.manual')}
        value={reference}
        onChangeText={setReference}
        autoCapitalize="characters"
        autoCorrect={false}
        testID="nearby-reference"
      />
      <Button
        label={t('nearby.join')}
        onPress={() => void join()}
        variant="secondary"
        disabled={busy || !reference}
        testID="nearby-join"
      />
      <Button
        label={t('nearby.fallback')}
        onPress={() => router.push('/send')}
        variant="secondary"
        testID="nearby-fallback"
      />
    </>
  );
}

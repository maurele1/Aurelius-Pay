import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { isValidAccountNumber, normalizeAccountNumber } from '@aurelius/ui/src/account-number';
import { useServices } from '../../src/services';
import { useSendFlow } from '../../src/state/send-flow';
import { Button, Field, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';

/** Recipient (spec ch. 7 "Préparation"): favorite, AURELIUS number or QR; the server names the holder. */
export default function Recipient() {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const flow = useSendFlow();
  const errorText = useErrorText();
  const [number, setNumber] = useState(flow.get().accountNumber ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const favorites = useResource(
    async () => (await api.favorites()).favorites,
    [api],
    (f) => f.length === 0,
  );

  const search = async (raw: string) => {
    const acct = normalizeAccountNumber(raw);
    if (!isValidAccountNumber(acct)) {
      setError(t('send.invalidNumber'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const lookup = await api.lookup(acct);
      flow.reset({ accountNumber: acct, lookup });
      router.push('/send/amount');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('send.title')}>
      <Field
        label={t('send.number')}
        placeholder={t('send.numberPlaceholder')}
        value={number}
        onChangeText={setNumber}
        autoCapitalize="characters"
        testID="account-number"
      />
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button
        label={t('send.search')}
        onPress={() => void search(number)}
        disabled={busy || !number.trim()}
        testID="search"
      />
      <Button
        label={t('send.scan')}
        onPress={() => router.push('/send/scan')}
        variant="secondary"
      />
      <Heading>{t('send.favorites')}</Heading>
      <StateView resource={favorites}>
        {(list) => (
          <View style={{ gap: 8 }}>
            {list.map((f) => (
              <Button
                key={f.favorite_id}
                label={`${f.nickname ?? f.display_name} · ${f.account_number_masked}`}
                variant="secondary"
                disabled={!f.available || busy}
                onPress={() => void search(f.account_number)}
              />
            ))}
          </View>
        )}
      </StateView>
    </Screen>
  );
}

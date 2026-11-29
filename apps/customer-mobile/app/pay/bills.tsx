import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import type { Biller } from '../../src/api/client';
import { isAppError } from '@aurelius/ui/src/api/errors';
import { useServices } from '../../src/services';
import { asLookup } from '../../src/state/pay-target';
import { useSendFlow } from '../../src/state/send-flow';
import { Body, Button, Field, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';

/** Bills (spec ch. 9): pick a biller, type the reference; the biller says what is due now. */
export default function Bills() {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const flow = useSendFlow();
  const errorText = useErrorText();
  const billers = useResource(
    async () => (await api.billers()).billers,
    [api],
    (b) => b.length === 0,
  );
  const [biller, setBiller] = useState<Biller | null>(null);
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const find = async () => {
    if (!biller) return;
    setBusy(true);
    setError(null);
    try {
      const found = await api.lookupInvoice(biller.biller_id, reference.trim());
      flow.reset({ lookup: asLookup(found), invoice: found.invoice });
      router.push('/pay/invoice');
    } catch (e) {
      setError(isAppError(e) && e.code === 'NOT_FOUND' ? t('pay.notFound') : errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('pay.billsTitle')}>
      <Heading>{t('pay.chooseBiller')}</Heading>
      <StateView resource={billers} emptyText={t('pay.billersEmpty')}>
        {(list) => (
          <View style={{ gap: 8 }}>
            {list.map((b) => (
              <Button
                key={b.biller_id}
                label={`${b.display_name} · ${t(`pay.category.${b.category}`)}`}
                variant={biller?.biller_id === b.biller_id ? 'primary' : 'secondary'}
                onPress={() => setBiller(b)}
                testID={`biller-${b.code}`}
              />
            ))}
          </View>
        )}
      </StateView>
      {biller ? (
        <>
          {biller.simulation ? <Notice>{t('pay.simulatedBiller')}</Notice> : null}
          <Field
            label={t('pay.reference')}
            placeholder={t('pay.referencePlaceholder')}
            value={reference}
            onChangeText={setReference}
            autoCapitalize="characters"
            testID="reference"
          />
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Button
            label={t('pay.find')}
            onPress={() => void find()}
            disabled={busy || reference.trim().length < 3}
            testID="find-invoice"
          />
        </>
      ) : (
        <Body muted>{t('pay.chooseBiller')}</Body>
      )}
    </Screen>
  );
}

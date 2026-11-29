import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parsePayUri } from '../../src/lib/qr';
import { useOpenPayTarget } from '../../src/state/pay-target';
import { Body, Button, Field, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

/** Pay (spec ch. 3, 8, 9): scan a merchant or request QR, open a payment link, or pay a bill. */
export default function Pay() {
  const { t } = useTranslation();
  const router = useRouter();
  const open = useOpenPayTarget();
  const errorText = useErrorText();
  const [link, setLink] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const openLink = async () => {
    const target = parsePayUri(link);
    if (!target || target.kind !== 'link') {
      setError(t('pay.invalidLink'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await open(target);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('pay.title')}>
      <Body>{t('pay.intro')}</Body>
      <Button label={t('pay.scan')} onPress={() => router.push('/pay/scan')} testID="pay-scan" />
      <Button
        label={t('pay.bills')}
        onPress={() => router.push('/pay/bills')}
        variant="secondary"
        testID="pay-bills"
      />
      <Button
        label={t('groups.title')}
        onPress={() => router.push('/groups')}
        variant="secondary"
        testID="pay-groups"
      />
      <Heading>{t('pay.linkLabel')}</Heading>
      <Field
        label={t('pay.linkLabel')}
        placeholder={t('pay.linkPlaceholder')}
        value={link}
        onChangeText={setLink}
        autoCapitalize="none"
        testID="payment-link"
      />
      <Body muted>{t('pay.noDebitOnOpen')}</Body>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button
        label={t('pay.openLink')}
        onPress={() => void openLink()}
        disabled={busy || !link.trim()}
        variant="secondary"
        testID="open-link"
      />
    </Screen>
  );
}

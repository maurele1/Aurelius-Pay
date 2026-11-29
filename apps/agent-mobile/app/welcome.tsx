import { Body, Button, Heading, Screen } from '@aurelius/ui/src/components';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';

/** First screen: this phone is linked from the customer app, then opens with its own passkey. */
export default function Welcome() {
  const { t } = useTranslation();
  const router = useRouter();
  return (
    <Screen title={t('welcome.title')}>
      <Body>{t('welcome.body')}</Body>
      <Heading>{t('welcome.howTitle')}</Heading>
      <Body muted>{t('welcome.how')}</Body>
      <Button label={t('welcome.link')} onPress={() => router.push('/link')} testID="go-link" />
      <Button
        label={t('welcome.login')}
        onPress={() => router.push('/login')}
        variant="secondary"
        testID="go-login"
      />
    </Screen>
  );
}

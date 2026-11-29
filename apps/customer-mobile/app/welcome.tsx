import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Switch, View } from 'react-native';
import { PasskeyCancelled } from '@aurelius/security/src/passkey';
import type { Language } from '../src/i18n';
import { useServices } from '../src/services';
import { Body, Button, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

/** Entry (spec ch. 3 and 5): language, fees and terms, consent, then the device passkey. */
export default function Welcome() {
  const { t, i18n } = useTranslation();
  const { api, passkey, settings, termsVersion } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choose = (lang: Language) => {
    void i18n.changeLanguage(lang);
    void settings.set('language', lang);
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const lang = i18n.language === 'en' ? 'en' : 'fr';
      const reg = await api.createRegistration(lang, termsVersion);
      const opts = await api.registrationOptions(reg.registration_token);
      const credential = await passkey.create(opts.options);
      await api.registerPasskey(reg.registration_token, opts.challenge_id, credential);
      await settings.set('registration-id', reg.registration_id);
      router.replace('/signup/identity');
    } catch (e) {
      setError(e instanceof PasskeyCancelled ? t('passkey.cancelled') : errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('welcome.title')}>
      <Heading>{t('language.title')}</Heading>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button
          label={t('language.fr')}
          onPress={() => choose('fr')}
          variant={i18n.language === 'fr' ? 'primary' : 'secondary'}
        />
        <Button
          label={t('language.en')}
          onPress={() => choose('en')}
          variant={i18n.language === 'en' ? 'primary' : 'secondary'}
        />
      </View>
      <Heading>{t('welcome.feesTitle')}</Heading>
      <Body>{t('welcome.feesBody')}</Body>
      <View style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
        <Switch
          value={accepted}
          onValueChange={setAccepted}
          accessibilityLabel={t('welcome.termsLabel')}
          testID="terms"
        />
        <View style={{ flex: 1 }}>
          <Body>{t('welcome.termsLabel')}</Body>
        </View>
      </View>
      <Heading>{t('passkey.createTitle')}</Heading>
      <Body muted>{t('passkey.createBody')}</Body>
      {passkey.simulated ? <Notice>{t('passkey.simulated')}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button
        label={t('welcome.create')}
        onPress={() => void create()}
        disabled={!accepted || busy}
        testID="create"
      />
      <Button
        label={t('welcome.login')}
        onPress={() => router.push('/login')}
        variant="secondary"
      />
    </Screen>
  );
}

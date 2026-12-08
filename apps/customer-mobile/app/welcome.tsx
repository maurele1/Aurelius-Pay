import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Switch, View } from 'react-native';
import { PasskeyCancelled } from '@aurelius/security/src/passkey';
import type { Language } from '../src/i18n';
import { useServices } from '../src/services';
import { Body, Button, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';
import { countryName, type OpenCountry } from '@aurelius/ui/src/countries';

/**
 * Entry (spec ch. 3 and 5): language, country, fees and terms, consent, then the device passkey.
 * The countries come from the server (ADR-0026); with a single one, it is chosen for the person.
 */
export default function Welcome() {
  const { t, i18n } = useTranslation();
  const { api, passkey, settings, termsVersion } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [countries, setCountries] = useState<OpenCountry[] | null>(null);
  const [country, setCountry] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api
      .countries()
      .then((r) => {
        if (!live) return;
        setCountries(r.countries);
        if (r.countries.length === 1) setCountry(r.countries[0]!.code);
      })
      .catch((e: unknown) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [api]); // errorText changes every render; the list is loaded once

  const choose = (lang: Language) => {
    void i18n.changeLanguage(lang);
    void settings.set('language', lang);
  };

  const create = async () => {
    if (!country) return;
    setBusy(true);
    setError(null);
    try {
      const lang = i18n.language === 'en' ? 'en' : 'fr';
      const reg = await api.createRegistration(lang, country, termsVersion);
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
      {countries && countries.length > 1 ? (
        <>
          <Heading>{t('welcome.countryTitle')}</Heading>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {countries.map((c) => (
              <Button
                key={c.code}
                label={countryName(c.code, i18n.language)}
                onPress={() => setCountry(c.code)}
                variant={country === c.code ? 'primary' : 'secondary'}
                testID={`country-${c.code}`}
              />
            ))}
          </View>
        </>
      ) : country ? (
        <Body muted>{t('welcome.country', { name: countryName(country, i18n.language) })}</Body>
      ) : countries ? (
        <Notice>{t('welcome.countryNone')}</Notice>
      ) : null}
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
        disabled={!accepted || !country || busy}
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

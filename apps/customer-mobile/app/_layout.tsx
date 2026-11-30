import { getLocales } from 'expo-localization';
import { Stack } from 'expo-router';
import { useEffect, useState } from 'react';
import { AppProviders } from '../src/app-providers';
import { defaultLanguage, initI18n, type Language } from '../src/i18n';
import { createServices } from '../src/runtime';
import { useScreenProtection } from '../src/screen-protection';
import { Loading } from '@aurelius/ui/src/components';

const services = createServices();

export default function RootLayout() {
  useScreenProtection();
  const [i18n, setI18n] = useState<ReturnType<typeof initI18n> | null>(null);
  useEffect(() => {
    void services.settings.get('language').then((saved) => {
      const lang =
        (saved as Language | null) ?? defaultLanguage(getLocales().map((l) => l.languageTag));
      setI18n(initI18n(lang));
    });
  }, []);
  if (!i18n) return <Loading />;
  return (
    <AppProviders services={services} i18n={i18n}>
      <Stack screenOptions={{ headerShown: true, headerTitle: '' }} />
    </AppProviders>
  );
}

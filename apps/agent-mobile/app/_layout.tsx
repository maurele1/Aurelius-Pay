import { getLocales } from 'expo-localization';
import { Stack } from 'expo-router';
import { useState } from 'react';
import { AppProviders } from '../src/app-providers';
import { defaultLanguage, initI18n } from '../src/i18n';
import { createServices } from '../src/runtime';
import { useScreenProtection } from '../src/screen-protection';

const services = createServices();

export default function RootLayout() {
  useScreenProtection();
  const [i18n] = useState(() => initI18n(defaultLanguage(getLocales().map((l) => l.languageTag))));
  return (
    <AppProviders services={services} i18n={i18n}>
      <Stack screenOptions={{ headerShown: true, headerTitle: '' }} />
    </AppProviders>
  );
}

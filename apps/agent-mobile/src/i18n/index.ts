import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { en } from './en';
import { fr } from './fr';

export type Language = 'fr' | 'en';

export function initI18n(language: Language) {
  const instance = i18next.createInstance();
  void instance.use(initReactI18next).init({
    resources: { fr: { translation: fr }, en: { translation: en } },
    lng: language,
    fallbackLng: 'fr',
    interpolation: { escapeValue: false },
    initAsync: false,
  });
  return instance;
}

/** French unless the phone is set to English. */
export function defaultLanguage(deviceLanguages: readonly string[]): Language {
  return deviceLanguages[0]?.startsWith('en') ? 'en' : 'fr';
}

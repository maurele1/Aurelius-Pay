'use client';

import { createContext, type ReactNode, useContext, useMemo, useState } from 'react';
import { BRAND_NAME } from '../brand';
import { en } from './en';
import { fr, type Messages } from './fr';

export type Language = 'fr' | 'en';
const DICTS: Record<Language, Messages> = { fr, en };

/** Looks up a dotted key ("org.balance") and fills {{placeholders}}. Unknown keys show the key. */
export function translate(
  lang: Language,
  key: string,
  vars: Record<string, string | number> = {},
): string {
  let node: unknown = DICTS[lang];
  for (const part of key.split('.')) {
    node =
      typeof node === 'object' && node !== null
        ? (node as Record<string, unknown>)[part]
        : undefined;
  }
  const text = typeof node === 'string' ? node : key;
  const all: Record<string, string | number> = { brand: BRAND_NAME, ...vars };
  return text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(all[name] ?? ''));
}

interface I18n {
  lang: Language;
  setLang: (l: Language) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const Ctx = createContext<I18n | null>(null);

export function I18nProvider({ initial, children }: { initial: Language; children: ReactNode }) {
  const [lang, setLang] = useState<Language>(initial);
  const value = useMemo<I18n>(
    () => ({ lang, setLang, t: (key, vars) => translate(lang, key, vars) }),
    [lang],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const v = useContext(Ctx);
  if (!v) throw new Error('I18nProvider missing');
  return v;
}

/** Collects every key of a dictionary, for the FR/EN parity test. */
export function keysOf(node: unknown, prefix = ''): string[] {
  if (typeof node !== 'object' || node === null) return [prefix];
  return Object.entries(node).flatMap(([k, v]) => keysOf(v, prefix ? `${prefix}.${k}` : k));
}

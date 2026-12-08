/**
 * @jest-environment node
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { en } from './en';
import { fr } from './fr';
import { defaultLanguage, errorKey } from './index';

function keys(obj: object, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null ? keys(v as object, `${prefix}${k}.`) : [`${prefix}${k}`],
  );
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

describe('i18n', () => {
  it('never writes the brand name into a translation (DEC-01 provisional: {{brand}})', () => {
    const all = JSON.stringify([fr, en]);
    expect(all).not.toMatch(/AURELIUS/); // the lowercase aurelius: link scheme is technical
    expect(all).toContain('{{brand}}');
  });

  it('French and English have exactly the same keys, none empty', () => {
    expect(keys(en).sort()).toEqual(keys(fr).sort());
    for (const k of keys(fr)) {
      const get = (o: object) =>
        k.split('.').reduce<unknown>((x, p) => (x as Record<string, unknown>)[p], o);
      expect(String(get(fr)).length).toBeGreaterThan(0);
      expect(String(get(en)).length).toBeGreaterThan(0);
    }
  });

  it('every literal key used by a screen exists', () => {
    const known = new Set(keys(fr));
    const root = join(__dirname, '..', '..');
    const used = new Set<string>();
    for (const file of [...sources(join(root, 'app')), ...sources(join(root, 'src'))]) {
      for (const m of readFileSync(file, 'utf8').matchAll(/\bt\(\s*'([a-zA-Z]+\.[a-zA-Z.]+)'/g))
        used.add(m[1]!);
    }
    expect(used.size).toBeGreaterThan(50);
    expect([...used].filter((k) => !known.has(k))).toEqual([]);
  });

  it('defaults to French; unknown error codes get the generic message', () => {
    expect(defaultLanguage(['en-GB'])).toBe('en');
    expect(defaultLanguage(['fr-CM'])).toBe('fr');
    expect(defaultLanguage([])).toBe('fr');
    expect(errorKey('INSUFFICIENT_FUNDS')).toBe('errors.INSUFFICIENT_FUNDS');
    expect(errorKey('SOMETHING_NEW')).toBe('errors.default');
  });
});

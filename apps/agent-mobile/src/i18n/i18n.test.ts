/**
 * @jest-environment node
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { en } from './en';
import { fr } from './fr';
import { defaultLanguage } from './index';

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
  it('French and English have exactly the same keys, none empty', () => {
    expect(keys(en).sort()).toEqual(keys(fr).sort());
    for (const k of keys(fr)) {
      const get = (o: object) =>
        k.split('.').reduce<unknown>((x, p) => (x as Record<string, unknown>)[p], o);
      expect(String(get(fr)).length).toBeGreaterThan(0);
      expect(String(get(en)).length).toBeGreaterThan(0);
    }
  });

  it('every literal key used by a screen or a shared component exists', () => {
    const known = new Set(keys(fr));
    const root = join(__dirname, '..', '..');
    const shared = join(root, '..', '..', 'packages', 'ui', 'src');
    const used = new Set<string>();
    for (const file of [
      ...sources(join(root, 'app')),
      ...sources(join(root, 'src')),
      ...sources(shared),
    ]) {
      for (const m of readFileSync(file, 'utf8').matchAll(/\bt\(\s*'([a-zA-Z]+\.[a-zA-Z.]+)'/g))
        used.add(m[1]!);
    }
    expect(used.size).toBeGreaterThan(50);
    expect([...used].filter((k) => !known.has(k))).toEqual([]);
  });

  it('names every withdrawal and deposit state', () => {
    for (const s of [
      'FUNDS_RESERVED',
      'ACCEPTED',
      'DELIVERY_IN_PROGRESS',
      'DELIVERY_DECLARED',
      'COMPLETED',
      'DISPUTED',
      'EXPIRED',
      'CANCELLED',
    ]) {
      expect(fr.withdrawal.status).toHaveProperty(s);
      expect(fr.deposit.status).toHaveProperty(s);
    }
  });

  it('defaults to French', () => {
    expect(defaultLanguage(['en-GB'])).toBe('en');
    expect(defaultLanguage(['fr-CM'])).toBe('fr');
    expect(defaultLanguage([])).toBe('fr');
  });
});

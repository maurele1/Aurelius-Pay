/** A country where accounts can be opened (GET /v1/countries, ADR-0026). */
export interface OpenCountry {
  code: string;
  currency: string;
  currency_decimals: number;
  time_zone: string;
}

/**
 * The country's name in the reader's language, from the platform (no country list is written in
 * the apps). Falls back to the ISO code where the platform has no names.
 */
export function countryName(code: string, locale: string): string {
  try {
    const names = new Intl.DisplayNames([locale], { type: 'region' });
    return names.of(code) ?? code;
  } catch {
    return code;
  }
}

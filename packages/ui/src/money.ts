/**
 * Money on the phone: integer minor units as strings, exactly as the API sends them (CLAUDE.md
 * money rule 2). Never a JavaScript number, never a float. The app only displays what the server
 * computed; the only amount it creates is what the customer types.
 */
/**
 * ISO 4217 decimals of the currencies the app can show (ADR-0026). The server's list of currencies
 * (ledger.currencies, GET /v1/countries) decides which ones are used; a currency missing here is
 * refused rather than shown with guessed decimals. Adding a currency to the ledger adds it here.
 */
const DECIMALS: Record<string, number> = {
  XAF: 0,
  XOF: 0,
  EUR: 2,
  USD: 2,
  GBP: 2,
  CAD: 2,
  CHF: 2,
  NGN: 2,
  GHS: 2,
  KES: 2,
  ZAR: 2,
  MAD: 2,
};
/** Narrow no-break space, the French thousands separator ("10 000 FCFA"). */
const GROUP = ' ';
const SYMBOL: Record<string, string> = { XAF: 'FCFA', XOF: 'FCFA' };

export function decimalsOf(currency: string): number {
  const d = DECIMALS[currency];
  if (d === undefined) throw new Error(`Unsupported currency ${currency}`);
  return d;
}

function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, GROUP);
}

/** "10000", "XAF" → "10 000 FCFA". Accepts a leading minus. */
export function formatMinor(amountMinor: string, currency: string, locale = 'fr'): string {
  if (!/^-?\d{1,19}$/.test(amountMinor)) throw new Error('Invalid amount');
  const negative = amountMinor.startsWith('-');
  const digits = BigInt(negative ? amountMinor.slice(1) : amountMinor).toString();
  const d = decimalsOf(currency);
  const whole = d === 0 ? digits : digits.padStart(d + 1, '0').slice(0, -d);
  const frac = d === 0 ? '' : digits.padStart(d + 1, '0').slice(-d);
  const sep = locale.startsWith('fr') ? ',' : '.';
  const body = group(whole) + (frac ? sep + frac : '');
  return `${negative ? '-' : ''}${body} ${SYMBOL[currency] ?? currency}`;
}

/**
 * What the customer typed → minor units string, or null if it is not a positive amount.
 * Spaces are ignored; XAF accepts no decimals.
 */
export function parseAmountInput(text: string, currency: string): string | null {
  const clean = text.replace(/[\s\u202f\u00a0]/g, '');
  const d = decimalsOf(currency);
  const re = d === 0 ? /^\d{1,19}$/ : new RegExp(`^\\d{1,19}([.,]\\d{1,${d}})?$`);
  if (!re.test(clean)) return null;
  const [whole, frac = ''] = clean.split(/[.,]/);
  const minor = BigInt(whole! + frac.padEnd(d, '0'));
  if (minor <= 0n || minor > 9_223_372_036_854_775_807n) return null;
  return minor.toString();
}

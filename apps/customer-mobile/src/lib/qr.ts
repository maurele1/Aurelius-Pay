import { isValidAccountNumber, normalizeAccountNumber } from '@aurelius/ui/src/account-number';

/**
 * Receive QR (ADR-0004 / Phase 4 plan): "aurelius:pay?v=1&acct=APCM…". It carries no amount and
 * no name; scanning it only fills the number, and the server lookup still names the holder.
 */
const PREFIX = 'aurelius:pay?';

export function receiveQrPayload(accountNumber: string): string {
  return `${PREFIX}v=1&acct=${accountNumber}`;
}

/** The account number in a scanned code, or null for anything that is not our exact format. */
export function parseReceiveQr(data: string): string | null {
  const target = parsePayUri(data);
  return target?.kind === 'account' ? target.accountNumber : null;
}

/**
 * What an AURELIUS PAY code names (ADR-0006): an account (receive QR), a merchant location (static
 * QR) or a payment request (signed link). None of them carries an amount the app would trust: the
 * server looks each one up, and the payer still confirms the quote with the PIN.
 */
export type PayTarget =
  | { kind: 'account'; accountNumber: string }
  | { kind: 'location'; locationId: string }
  | { kind: 'link'; token: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LINK = /^pl1_[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;

export function parsePayUri(raw: string): PayTarget | null {
  const data = raw.trim();
  if (LINK.test(data)) return { kind: 'link', token: data };
  if (!data.startsWith(PREFIX)) return null;
  const params = new Map<string, string>();
  for (const part of data.slice(PREFIX.length).split('&')) {
    const [k, v, ...rest] = part.split('=');
    if (!k || v === undefined || rest.length || params.has(k)) return null;
    params.set(k, v);
  }
  if (params.size !== 2 || params.get('v') !== '1') return null;
  const acct = params.get('acct');
  if (acct !== undefined) {
    const n = normalizeAccountNumber(acct);
    return isValidAccountNumber(n) ? { kind: 'account', accountNumber: n } : null;
  }
  const loc = params.get('loc');
  if (loc !== undefined) return UUID.test(loc) ? { kind: 'location', locationId: loc } : null;
  const link = params.get('link');
  if (link !== undefined) return LINK.test(link) ? { kind: 'link', token: link } : null;
  return null;
}

/**
 * Rendezvous QR of a proximity session (ADR-0020): "aurelius:meet?v=1&ref=PX…". It carries only an
 * opaque, short-lived reference: no name, no AP code, no amount, no PIN. The server checks it and
 * shows each person the other's verified identity.
 */
const MEET_PREFIX = 'aurelius:meet?';
export const MEET_REFERENCE = /^PX[0-9A-HJKMNP-TV-Z]{20}$/;

export function parseMeetQr(raw: string): string | null {
  const data = raw.trim();
  // Versioned, small and exact: anything else is refused, never interpreted.
  if (data.length > 64 || !data.startsWith(MEET_PREFIX)) return null;
  const params = new Map<string, string>();
  for (const part of data.slice(MEET_PREFIX.length).split('&')) {
    const [k, v, ...rest] = part.split('=');
    if (!k || v === undefined || rest.length || params.has(k)) return null;
    params.set(k, v);
  }
  if (params.size !== 2 || params.get('v') !== '1') return null;
  const ref = params.get('ref');
  return ref !== undefined && MEET_REFERENCE.test(ref) ? ref : null;
}

import { isValidAccountNumber, normalizeAccountNumber } from './account-number';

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
  if (!data.startsWith(PREFIX)) return null;
  const params = new Map<string, string>();
  for (const part of data.slice(PREFIX.length).split('&')) {
    const [k, v, ...rest] = part.split('=');
    if (!k || v === undefined || rest.length || params.has(k)) return null;
    params.set(k, v);
  }
  if (params.size !== 2 || params.get('v') !== '1') return null;
  const acct = normalizeAccountNumber(params.get('acct') ?? '');
  return isValidAccountNumber(acct) ? acct : null;
}

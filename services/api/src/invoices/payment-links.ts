import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Payment links (spec ch. 8): "pl1_<id>.<signature>", where id is the link's random UUID and the
 * signature an HMAC-SHA256 under a server key that is never in the code. Nothing personal and no
 * amount travels in the link: the server looks the request up, checks its expiry, and opening it
 * never debits anyone.
 */
const PREFIX = 'pl1_';
const TOKEN = /^pl1_([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

/** What the apps put in a QR code or share as a link. */
export const PAY_URI_PREFIX = 'aurelius:pay?v=1&';

function mac(key: Buffer, idPart: string): Buffer {
  return createHmac('sha256', key).update(`aurelius-payment-link-v1|${idPart}`, 'utf8').digest();
}

export function signPaymentLink(key: Buffer, linkId: string): string {
  const idPart = Buffer.from(linkId.replace(/-/g, ''), 'hex').toString('base64url');
  return `${PREFIX}${idPart}.${mac(key, idPart).toString('base64url')}`;
}

/** The link id when the signature is valid, otherwise null (same answer for any forgery). */
export function verifyPaymentLink(key: Buffer, token: string): string | null {
  const m = TOKEN.exec(token);
  if (!m) return null;
  const [, idPart, sig] = m as unknown as [string, string, string];
  const expected = mac(key, idPart);
  const given = Buffer.from(sig, 'base64url');
  // Only the canonical spelling: unused low bits of the last character must not alias a token.
  if (given.toString('base64url') !== sig) return null;
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const hex = Buffer.from(idPart, 'base64url').toString('hex');
  if (hex.length !== 32) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function paymentLinkUri(token: string): string {
  return `${PAY_URI_PREFIX}link=${token}`;
}

export function locationQrUri(locationId: string): string {
  return `${PAY_URI_PREFIX}loc=${locationId}`;
}

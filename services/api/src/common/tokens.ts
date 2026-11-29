import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Opaque bearer tokens: a type prefix plus 256 random bits. Only the SHA-256 digest is stored, so a
 * database leak does not reveal usable tokens.
 */
/**
 * pvt = single-use PIN verification token of one payment order (never a session credential).
 * lnk = device-link token: may register one passkey for the Business portal, nothing else.
 * rcs = recovery case secret: kept by the customer to collect, once, the token of an approved
 *       identity review (never a credential by itself).
 */
export type TokenKind = 'reg' | 'acc' | 'ref' | 'rec' | 'pvt' | 'lnk' | 'rcs';

export function newToken(kind: TokenKind): { token: string; hash: string } {
  const token = `ap${kind}_${randomBytes(32).toString('base64url')}`;
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function tokenKind(token: string): TokenKind | undefined {
  const m = /^ap(reg|acc|ref|rec|pvt|lnk|rcs)_[A-Za-z0-9_-]{43}$/.exec(token);
  return m ? (m[1] as TokenKind) : undefined;
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

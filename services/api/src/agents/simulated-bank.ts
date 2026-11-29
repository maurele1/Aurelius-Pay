import { createHmac } from 'node:crypto';
import { stableStringify } from '../common/stable-json.js';
import { safeEqual } from '../common/tokens.js';

/**
 * SIMULATION: the partner bank does not exist yet (DEC-05). The simulated bank tells the API that
 * a transfer was received by a notice signed with HMAC-SHA256 under SIMULATED_BANK_KEY, over the
 * canonical JSON of the notice. A real bank integration replaces this with its own verified
 * channel; the key is refused in production (config.ts).
 */
export function signSettlement(key: Buffer, notice: unknown): string {
  return `v1=${createHmac('sha256', key).update(stableStringify(notice), 'utf8').digest('hex')}`;
}

export function verifySettlement(key: Buffer, notice: unknown, signature: string): boolean {
  return safeEqual(signSettlement(key, notice), signature);
}

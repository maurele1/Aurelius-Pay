import { createHash } from 'node:crypto';
import type { AppConfig } from '../config.js';

export type BillerCategory = 'ELECTRICITY' | 'WATER' | 'SCHOOL' | 'HEALTH' | 'RENT';

/** What the biller's server says about one reference: payable or not, and the current amount. */
export interface BillerInvoice {
  amountMinor: bigint;
  currency: string;
  allowPartial: boolean;
  dueDate: string | null;
  publicLabel: string;
  /** Kept for the issuer only, never sent to a payer (spec ch. 9, TC-D02). */
  privateDetails: Record<string, string> | null;
}

export abstract class BillerConnector {
  abstract readonly simulation: boolean;
  abstract lookup(
    biller: { code: string; category: BillerCategory },
    reference: string,
  ): Promise<BillerInvoice | null>;
}

/**
 * SIMULATION: no real biller is connected (lot L06 waits for contracts). Answers from the
 * reference alone, deterministically, with fictional data. Refuses to start in production.
 *
 * Scenario references (documented in ADR-0006):
 *   - starting with UNKNOWN: no such invoice;
 *   - ending with -A<digits>: that amount in XAF (for example INV-1-A15000 is 15 000);
 *   - starting with PARTIAL or FULL: partial payment allowed or not, whatever the category;
 *   - otherwise an amount between 1 000 and 25 000 XAF derived from the reference; school and
 *     health bills accept partial payments, the others must be paid in full.
 */
export class SimulatedBillerConnector extends BillerConnector {
  readonly simulation = true;

  constructor(config: Pick<AppConfig, 'appEnv'>) {
    super();
    if (config.appEnv === 'production') {
      throw new Error('SIMULATION biller connector cannot run with APP_ENV=production');
    }
  }

  lookup(
    biller: { code: string; category: BillerCategory },
    reference: string,
  ): Promise<BillerInvoice | null> {
    if (reference.startsWith('UNKNOWN')) return Promise.resolve(null);
    const explicit = /-A(\d{1,9})$/.exec(reference);
    const digest = createHash('sha256').update(`${biller.code}|${reference}`).digest();
    const amountMinor = explicit
      ? BigInt(explicit[1]!)
      : 1000n + BigInt(digest.readUInt32BE(0) % 49) * 500n;
    if (amountMinor <= 0n) return Promise.resolve(null);
    const allowPartial = reference.startsWith('PARTIAL')
      ? true
      : reference.startsWith('FULL')
        ? false
        : biller.category === 'SCHOOL' || biller.category === 'HEALTH';
    const privateDetails =
      biller.category === 'HEALTH'
        ? { diagnosis: 'Fictional diagnosis (simulation)', patient: 'Fictional patient' }
        : biller.category === 'SCHOOL'
          ? { student: 'Fictional student (simulation)' }
          : null;
    return Promise.resolve({
      amountMinor,
      currency: 'XAF',
      allowPartial,
      dueDate: null,
      publicLabel: reference,
      privateDetails,
    });
  }
}

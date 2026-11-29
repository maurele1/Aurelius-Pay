import type { AppConfig } from '../config.js';
import { SIMULATED_REVIEW_SUFFIX } from '../identity/kyc.connector.js';

export interface KybSubmission {
  legalName: string;
  registrationNumber: string;
  country: string;
  address: string;
}

export interface KybResult {
  status: 'VERIFIED' | 'PENDING' | 'REJECTED';
  simulation: boolean;
}

export abstract class KybConnector {
  abstract readonly simulation: boolean;
  abstract check(submission: KybSubmission): Promise<KybResult>;
}

/**
 * SIMULATION: no business-verification (KYB) provider exists yet (DEC-07). Approves every complete
 * submission, except a registration number ending in REVIEW, left PENDING for the compliance
 * queue (ADR-0014). Refuses to start in production; every result carries simulation: true.
 */
export class SimulatedKybConnector extends KybConnector {
  readonly simulation = true;

  constructor(config: Pick<AppConfig, 'appEnv'>) {
    super();
    if (config.appEnv === 'production') {
      throw new Error('SIMULATION KYB connector cannot run with APP_ENV=production');
    }
  }

  check(s: KybSubmission): Promise<KybResult> {
    const complete = Boolean(s.legalName && s.registrationNumber && s.country && s.address);
    if (!complete) return Promise.resolve({ status: 'REJECTED', simulation: true });
    const review = s.registrationNumber
      .toUpperCase()
      .replace(/[^0-9A-Z]/g, '')
      .endsWith(SIMULATED_REVIEW_SUFFIX);
    return Promise.resolve({ status: review ? 'PENDING' : 'VERIFIED', simulation: true });
  }
}

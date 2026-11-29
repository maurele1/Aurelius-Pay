import type { AppConfig } from '../config.js';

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
 * submission. Refuses to start in production; every result carries simulation: true.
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
    return Promise.resolve({ status: complete ? 'VERIFIED' : 'REJECTED', simulation: true });
  }
}

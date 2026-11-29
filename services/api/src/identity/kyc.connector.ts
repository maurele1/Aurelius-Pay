import type { AppConfig } from '../config.js';

export interface KycSubmission {
  userId: string;
  country: string;
  documentType: string;
  birthDate: string;
}

export interface KycResult {
  status: 'VERIFIED' | 'PENDING' | 'REJECTED';
  simulation: boolean;
}

export abstract class KycConnector {
  abstract readonly simulation: boolean;
  abstract check(submission: KycSubmission): Promise<KycResult>;
}

/**
 * SIMULATION: no KYC provider exists yet (DEC-07). Approves every complete submission.
 * Refuses to start in production, and every result it returns carries simulation: true.
 */
export class SimulatedKycConnector extends KycConnector {
  readonly simulation = true;

  constructor(config: Pick<AppConfig, 'appEnv'>) {
    super();
    if (config.appEnv === 'production') {
      throw new Error('SIMULATION KYC connector cannot run with APP_ENV=production');
    }
  }

  check(submission: KycSubmission): Promise<KycResult> {
    const complete = Boolean(submission.documentType && submission.birthDate && submission.country);
    return Promise.resolve({ status: complete ? 'VERIFIED' : 'REJECTED', simulation: true });
  }
}

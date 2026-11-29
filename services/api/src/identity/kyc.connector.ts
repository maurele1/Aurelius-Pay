import type { AppConfig } from '../config.js';

export interface KycSubmission {
  userId: string;
  country: string;
  documentType: string;
  birthDate: string;
  /** Normalized (A-Z 0-9). Never stored in clear by the app. */
  documentNumber: string;
}

export interface KycResult {
  status: 'VERIFIED' | 'PENDING' | 'REJECTED';
  simulation: boolean;
}

export abstract class KycConnector {
  abstract readonly simulation: boolean;
  abstract check(submission: KycSubmission): Promise<KycResult>;
}

/** SIMULATION only: a document or registration number ending in REVIEW goes to the queue. */
export const SIMULATED_REVIEW_SUFFIX = 'REVIEW';

/**
 * SIMULATION: no KYC provider exists yet (DEC-07). Approves every complete submission, except a
 * document number ending in REVIEW, left PENDING for the compliance queue (ADR-0014).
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
    if (!complete) return Promise.resolve({ status: 'REJECTED', simulation: true });
    const review = submission.documentNumber.endsWith(SIMULATED_REVIEW_SUFFIX);
    return Promise.resolve({ status: review ? 'PENDING' : 'VERIFIED', simulation: true });
  }
}

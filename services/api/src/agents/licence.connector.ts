import type { AppConfig } from '../config.js';

export interface LicenceRequest {
  organizationId: string;
  legalName: string;
  country: string;
}

export interface LicenceResult {
  status: 'GRANTED' | 'REFUSED';
  reference: string;
  simulation: boolean;
}

export abstract class AgentLicenceConnector {
  abstract readonly simulation: boolean;
  abstract check(request: LicenceRequest): Promise<LicenceResult>;
}

/**
 * SIMULATION: no regulated partner validates agent licences yet (spec ch. 11, CEMAC S01 art.
 * 63-66). Grants a licence to every verified organization. Refuses to start in production; every
 * result carries simulation: true.
 */
export class SimulatedAgentLicenceConnector extends AgentLicenceConnector {
  readonly simulation = true;

  constructor(config: Pick<AppConfig, 'appEnv'>) {
    super();
    if (config.appEnv === 'production') {
      throw new Error('SIMULATION agent licence connector cannot run with APP_ENV=production');
    }
  }

  check(r: LicenceRequest): Promise<LicenceResult> {
    return Promise.resolve({
      status: r.legalName && r.country ? 'GRANTED' : 'REFUSED',
      reference: `SIM-AGT-${r.organizationId.slice(0, 8).toUpperCase()}`,
      simulation: true,
    });
  }
}

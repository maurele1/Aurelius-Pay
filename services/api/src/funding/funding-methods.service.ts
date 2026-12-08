import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import type { Queryable } from '../common/audit.service.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import {
  type FundingConnector,
  type FundingConnectorName,
  type FundingMethod,
  SimulatedFundingConnector,
} from './funding.connector.js';

export interface OpenFundingMethod {
  method: FundingMethod;
  connector: FundingConnectorName;
  providerName: string | null;
  simulation: boolean;
}

/**
 * Which funding methods a country offers (ADR-0028), and the connector that serves each. The table
 * app.funding_methods is the only source: nothing in the code names a provider for a country, and
 * every method starts closed. In production the API refuses to start while an open method is
 * served by a simulated connector.
 */
@Injectable()
export class FundingMethodsService implements OnModuleInit {
  private readonly logger = new Logger('Funding');
  private readonly connectors = new Map<string, FundingConnector>();

  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    if (config.appEnv !== 'production') {
      this.connectors.set(
        'SIMULATED',
        new SimulatedFundingConnector({ appEnv: config.appEnv, key: config.simulatedFundingKey }),
      );
    }
  }

  async onModuleInit(): Promise<void> {
    if (this.config.appEnv !== 'production') {
      // Every connector built in the code is available outside production.
      this.logger.warn('SIMULATION: funding methods are served by the simulated connector');
      return;
    }
    const { rows } = await this.pool.query<{ country: string; method: string; connector: string }>(
      'SELECT country, method, connector FROM app.funding_methods WHERE enabled',
    );
    const unserved = rows.filter((r) => !this.connectors.has(r.connector));
    if (unserved.length > 0) {
      const which = unserved.map((r) => `${r.country}/${r.method} (${r.connector})`).join(', ');
      throw new Error(`Open funding methods without a usable connector: ${which}`);
    }
  }

  /** The open methods of a country, in a stable order. */
  async open(country: string, db: Queryable = this.pool): Promise<OpenFundingMethod[]> {
    const { rows } = await db.query<{
      method: FundingMethod;
      connector: FundingConnectorName;
      provider_name: string | null;
    }>(
      `SELECT method, connector, provider_name FROM app.funding_methods
        WHERE country = $1 AND enabled ORDER BY method`,
      [country],
    );
    return rows.map((r) => ({
      method: r.method,
      connector: r.connector,
      providerName: r.provider_name,
      simulation: this.connector(r.connector).simulation,
    }));
  }

  /**
   * The connector of an open method of a country. A closed or unknown method answers
   * PRICING_NOT_CONFIGURED with component FUNDING_METHOD: it is not available yet.
   */
  async require(
    country: string,
    method: FundingMethod,
    db: Queryable = this.pool,
  ): Promise<FundingConnector> {
    const found = (await this.open(country, db)).find((m) => m.method === method);
    if (!found) {
      throw new ApiError('PRICING_NOT_CONFIGURED', 'This funding method is not available', {
        component: 'FUNDING_METHOD',
      });
    }
    return this.connector(found.connector);
  }

  /** A connector built in this environment, or undefined (the simulated one is absent in production). */
  connectorNamed(name: string): FundingConnector | undefined {
    return this.connectors.get(name);
  }

  private connector(name: string): FundingConnector {
    const c = this.connectors.get(name);
    if (!c) throw new Error(`Funding connector ${name} is not available in this environment`);
    return c;
  }
}

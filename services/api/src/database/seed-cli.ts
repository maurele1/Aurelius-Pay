import { Logger } from '@nestjs/common';
import pg from 'pg';
import { loadConfig } from '../config.js';
import { seedPlaceholderPricing } from './migrate.js';
import { seedSimulatedBillers } from './seed-billers.js';

// Development only: loads the fictional (SIMULATION) fee and tax rules and billers. Refused in production.
async function main(): Promise<void> {
  const config = loadConfig();
  const client = new pg.Client({
    connectionString: process.env['MIGRATION_DATABASE_URL'] ?? config.databaseUrl,
  });
  await client.connect();
  try {
    await seedPlaceholderPricing(client, config.appEnv);
    new Logger('Seed').warn('SIMULATION: fictional placeholder fee and tax rules loaded');
    await seedSimulatedBillers(client, config.appEnv);
    new Logger('Seed').warn('SIMULATION: fictional billers loaded');
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  new Logger('Seed').error((err as Error).message);
  process.exitCode = 1;
});

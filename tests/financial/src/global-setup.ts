import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import {
  runMigrations,
  seedPlaceholderPricing,
} from '../../../services/api/src/database/migrate.js';
import { seedSimulatedBillers } from '../../../services/api/src/database/seed-billers.js';

/**
 * Creates a throwaway database, applies every migration as the owner, and drops it afterwards.
 * TEST_DATABASE_URL must point to a server where that user may CREATE DATABASE (docker compose does).
 */
const ADMIN_URL =
  process.env['TEST_DATABASE_URL'] ?? 'postgres://aurelius:aurelius_dev@localhost:5432/aurelius';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const dbName = `aurelius_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);

  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  const owner = new pg.Client({ connectionString: url.toString() });
  await owner.connect();
  // Test packages may set up in parallel; migrations create cluster-wide roles, so serialize them
  // with a lock taken on the shared admin database.
  await admin.query('SELECT pg_advisory_lock(424242)');
  try {
    await runMigrations(owner);
    // XTS is the ISO 4217 code reserved for testing; used only to test currency mismatches.
    await owner.query("INSERT INTO ledger.currencies (code, minor_unit) VALUES ('XTS', 0)");
    // Fictional fee and tax rules (XAF only): XTS stays without pricing to test the missing-config path.
    await seedPlaceholderPricing(owner, 'test');
    await seedSimulatedBillers(owner, 'test');
  } finally {
    await admin.query('SELECT pg_advisory_unlock(424242)');
    await owner.end();
  }
  project.provide('databaseUrl', url.toString());

  return async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  };
}

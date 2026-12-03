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

/**
 * Creates a fresh database next to the one `adminUrl` points to, migrated and seeded, and returns
 * its URL and how to drop it. Also used by end-to-end files that change global state (ADR-0024).
 */
export async function createTestDatabase(
  adminUrl: string,
  prefix = 'aurelius_test',
): Promise<{ url: string; drop: () => Promise<void> }> {
  const dbName = `${prefix}_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);

  const url = new URL(adminUrl);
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
  if (prefix !== 'aurelius_test') {
    // A file's own database: dropped with the shared one (below), so nothing is held open here.
    await admin.end();
    return { url: url.toString(), drop: () => Promise.resolve() };
  }
  return {
    url: url.toString(),
    drop: async () => {
      // Databases that test files made for themselves (named after this one) go with it.
      const { rows } = await admin.query<{ datname: string }>(
        `SELECT datname FROM pg_database WHERE datname = $1 OR datname LIKE $1 || '\\_own\\_%'`,
        [dbName],
      );
      for (const r of rows) await admin.query(`DROP DATABASE IF EXISTS ${r.datname} WITH (FORCE)`);
      await admin.end();
    },
  };
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const { url, drop } = await createTestDatabase(ADMIN_URL);
  project.provide('databaseUrl', url);
  return drop;
}

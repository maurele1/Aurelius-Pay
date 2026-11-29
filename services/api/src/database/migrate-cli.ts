import { Logger } from '@nestjs/common';
import pg from 'pg';
import { loadConfig } from '../config.js';
import { runMigrations } from './migrate.js';

// Runs as the login user of MIGRATION_DATABASE_URL (schema owner), not as the application role.
async function main(): Promise<void> {
  const config = loadConfig();
  const client = new pg.Client({
    connectionString: process.env['MIGRATION_DATABASE_URL'] ?? config.databaseUrl,
  });
  await client.connect();
  try {
    const { applied, skipped } = await runMigrations(client);
    new Logger('Migrations').log(`applied ${applied.length}, already applied ${skipped.length}`);
    for (const name of applied) new Logger('Migrations').log(`applied ${name}`);
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  new Logger('Migrations').error((err as Error).message);
  process.exitCode = 1;
});

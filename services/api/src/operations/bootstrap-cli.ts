import { Logger } from '@nestjs/common';
import pg from 'pg';
import { loadConfig } from '../config.js';
import { bootstrapAccessAdmins } from './bootstrap.js';

// pnpm --filter @aurelius/api ops:bootstrap "First Admin" "Second Admin"
// Runs as the schema owner (MIGRATION_DATABASE_URL). Prints each enrollment code once: hand it to
// that person only; they type it on the operations portal to register their passkey.
async function main(): Promise<void> {
  const config = loadConfig();
  const [a, b] = process.argv.slice(2);
  const client = new pg.Client({
    connectionString: process.env['MIGRATION_DATABASE_URL'] ?? config.databaseUrl,
  });
  await client.connect();
  try {
    const admins = await bootstrapAccessAdmins(client, config.appEnv, [a ?? '', b ?? '']);
    for (const admin of admins) {
      // stdout on purpose: shown once to whoever runs the command, never written to a log file.
      process.stdout.write(
        `${admin.display_name}: ${admin.code} (valid until ${admin.expires_at})\n`,
      );
    }
    new Logger('Operations').warn('SIMULATION: first access administrators created');
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  new Logger('Operations').error((err as Error).message);
  process.exitCode = 1;
});

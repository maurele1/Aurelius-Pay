import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

/** database/migrations at the repository root (same depth from src/ and dist/). */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(
  new URL('../../../../database/migrations', import.meta.url),
);

const MIGRATION_FILE = /^\d{4}_[a-z0-9_]+\.sql$/;
// Arbitrary constant so that two migration runs never interleave.
const MIGRATION_LOCK_ID = 7_301_884_221;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Applies pending SQL migrations in name order, each in its own transaction.
 * An already-applied migration whose file content changed is an error: write a new migration instead.
 * Must run as the schema owner, never as the application role.
 */
export async function runMigrations(
  client: pg.ClientBase,
  dir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<MigrationResult> {
  const files = (await readdir(dir)).filter((f) => MIGRATION_FILE.test(f)).sort();
  const result: MigrationResult = { applied: [], skipped: [] };

  await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM public.schema_migrations',
    );
    const done = new Map(rows.map((r) => [r.name, r.checksum]));

    for (const file of files) {
      const sql = await readFile(join(dir, file), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const previous = done.get(file);
      if (previous !== undefined) {
        if (previous !== checksum) {
          throw new Error(`Migration ${file} was modified after being applied`);
        }
        result.skipped.push(file);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)',
          [file, checksum],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err });
      }
      result.applied.push(file);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
  }
  return result;
}

/** database/seeds at the repository root. */
export const DEFAULT_SEEDS_DIR = fileURLToPath(
  new URL('../../../../database/seeds', import.meta.url),
);

/**
 * Loads the FICTIONAL pricing used in development and tests (see database/seeds). Refused when
 * APP_ENV=production: real fees and taxes only arrive through the approved configuration process.
 */
export async function seedPlaceholderPricing(
  client: pg.ClientBase,
  appEnv: string,
  dir: string = DEFAULT_SEEDS_DIR,
): Promise<void> {
  if (appEnv === 'production') {
    throw new Error('Placeholder pricing is fictional and must never be loaded in production');
  }
  await client.query(await readFile(join(dir, 'placeholder_pricing.sql'), 'utf8'));
}

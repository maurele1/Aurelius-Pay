import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import {
  DEFAULT_MIGRATIONS_DIR,
  runMigrations,
} from '../../../services/api/src/database/migrate.js';

const owner = new pg.Client({ connectionString: inject('databaseUrl') });
await owner.connect();
afterAll(() => owner.end());

describe('migrations', () => {
  it('re-running applies nothing new', async () => {
    const { applied, skipped } = await runMigrations(owner);
    expect(applied).toEqual([]);
    expect(skipped).toContain('0001_ledger.sql');
  });

  it('refuses to run when an applied migration was modified', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'migrations-'));
    const original = await readFile(join(DEFAULT_MIGRATIONS_DIR, '0001_ledger.sql'), 'utf8');
    await writeFile(join(dir, '0001_ledger.sql'), `${original}\n-- edited`);
    await expect(runMigrations(owner, dir)).rejects.toThrow(/modified after being applied/);
  });
});

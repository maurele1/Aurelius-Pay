// Fails when generated/api.d.ts no longer matches openapi.yaml (run `pnpm --filter @aurelius/contracts generate`).
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'contracts-'));
const out = join(dir, 'api.d.ts');
execFileSync('pnpm', ['exec', 'openapi-typescript', 'openapi.yaml', '-o', out], {
  stdio: 'ignore',
});
const fresh = readFileSync(out, 'utf8');
const committed = readFileSync('generated/api.d.ts', 'utf8');
if (fresh !== committed) {
  process.stderr.write(
    'generated/api.d.ts is out of date: run pnpm --filter @aurelius/contracts generate\n',
  );
  process.exit(1);
}
process.stdout.write('generated/api.d.ts matches openapi.yaml\n');

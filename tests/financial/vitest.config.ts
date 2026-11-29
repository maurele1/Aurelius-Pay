import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['src/**/*.spec.ts'],
    environment: 'node',
    globalSetup: ['src/global-setup.ts'],
    // All files share one database, and the append-only spec makes the schema owner attempt
    // TRUNCATE, which takes ACCESS EXCLUSIVE locks before the trigger rejects it. Running files
    // in parallel let that collide with other files' postings (deadlock 40P01 in CI).
    // Concurrency is still exercised inside each file through the connection pools.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});

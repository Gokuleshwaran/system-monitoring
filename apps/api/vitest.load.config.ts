import { defineConfig } from 'vitest/config';

// Load measurements (E7-8 AC 7, and later E7-6 AC 8). Run on demand, never in CI:
// `DATABASE_URL=postgresql://smd_api:smd_api_dev_only@127.0.0.1:54322/postgres pnpm --filter @smd/api test:load`.
export default defineConfig({
  resolve: { conditions: ['source'] },
  ssr: { resolve: { conditions: ['source'] } },
  test: {
    environment: 'node',
    include: ['src/**/*.load.test.ts'],
    fileParallelism: false,
    testTimeout: 15 * 60_000,
    hookTimeout: 120_000,
  },
});

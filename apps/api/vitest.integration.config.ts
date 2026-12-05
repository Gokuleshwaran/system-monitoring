import { defineConfig } from 'vitest/config';

// Integration tests talk to a real local Postgres (the database-only Supabase stack of CI and of
// docs/database/migrations.md): `DATABASE_URL=postgresql://smd_api:smd_api_dev_only@127.0.0.1:54322/postgres
// pnpm --filter @smd/api test:integration`. They run as the real least-privilege role `smd_api`.
export default defineConfig({
  resolve: { conditions: ['source'] },
  ssr: { resolve: { conditions: ['source'] } },
  test: {
    environment: 'node',
    include: ['src/**/*.integration.test.ts'],
    // One file at a time: the tests share one database.
    fileParallelism: false,
    testTimeout: 20_000,
  },
});

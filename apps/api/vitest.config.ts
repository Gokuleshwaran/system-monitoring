import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Workspace packages resolve to their source in tests (the `source` export condition).
  resolve: { conditions: ['source'] },
  ssr: { resolve: { conditions: ['source'] } },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Integration tests need a database and run with `pnpm --filter @smd/api test:integration`.
    exclude: [
      '**/node_modules/**',
      'src/**/*.integration.test.ts',
      // Load measurements run on demand with `pnpm --filter @smd/api test:load`.
      'src/**/*.load.test.ts',
    ],
    coverage: {
      provider: 'v8',
      reportsDirectory: './coverage',
      reporter: ['text', 'html', 'lcov', 'json-summary'],
    },
  },
});

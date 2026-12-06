import { defineConfig, devices } from '@playwright/test';
import {
  API_URL,
  SUPABASE_ANON_KEY,
  SUPABASE_URL,
} from './e2e/support/backend';

const port = 3100;

// The dashboard runs with a fake Supabase and API address; the tests answer both in the browser (e2e/support/backend.ts).
export default defineConfig({
  testDir: './e2e',
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { baseURL: `http://localhost:${port}` },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `pnpm exec next dev --port ${port}`,
    url: `http://localhost:${port}/login`,
    // A server started by hand would not have the fake addresses below, so a fresh one is always used.
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      NEXT_PUBLIC_API_BASE_URL: API_URL,
      NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: SUPABASE_ANON_KEY,
    },
  },
});

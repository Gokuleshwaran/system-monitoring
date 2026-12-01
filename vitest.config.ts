import { defineConfig } from 'vitest/config';

// Root entry: runs every workspace's own vitest.config.ts as a project.
export default defineConfig({
  test: {
    projects: ['apps/*', 'packages/*'],
  },
});

import { loadEnv } from './config/env.js';

// Fails fast (exit code 1) if the environment is invalid. The HTTP server comes with the Express foundation story.
const env = loadEnv();
console.info(
  `API configuration loaded (${env.NODE_ENV}, port ${env.API_PORT})`,
);

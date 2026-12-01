import { loadEnv } from './config/env.js';

// Fails fast (exit code 1) if the environment is invalid. Agent lifecycle comes with the agent skeleton story.
const env = loadEnv();
console.info(`Agent configuration loaded (log level ${env.LOG_LEVEL})`);

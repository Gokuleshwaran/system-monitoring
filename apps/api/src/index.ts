import { createApp } from './app.js';
import { loadEnv } from './config/env.js';
import { createLogger } from './logging/logger.js';
import { healthRoutes } from './routes/health.js';
import { installShutdownHandlers, startServer } from './server.js';

// Fails fast (exit code 1) if the environment is invalid.
const env = loadEnv();
const logger = createLogger({ level: env.LOG_LEVEL });

// Readiness checks the database from E7-3; until then the API has nothing to wait for.
const { app, routes } = createApp({
  logger,
  webOrigins: env.WEB_ORIGINS,
  routes: [...healthRoutes({ isReady: () => Promise.resolve(true) })],
});
logger.info(
  {
    env: env.NODE_ENV,
    routes: routes.map((route) => `${route.method} ${route.path}`),
  },
  'API configuration loaded',
);

const running = await startServer({ app, port: env.API_PORT, logger });
installShutdownHandlers(running, logger);

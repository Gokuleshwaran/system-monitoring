import { createApp } from './app.js';
import { loadEnv } from './config/env.js';
import { connectDatabase } from './db/connect.js';
import { createLogger } from './logging/logger.js';
import { healthRoutes } from './routes/health.js';
import { installShutdownHandlers, startServer } from './server.js';

// Fails fast (exit code 1) if the environment is invalid.
const env = loadEnv();
const logger = createLogger({ level: env.LOG_LEVEL });

// The pool connects lazily: the API starts even when the database is down, and `ready` says so (503).
const db = connectDatabase(env);

const { app, routes } = createApp({
  logger,
  webOrigins: env.WEB_ORIGINS,
  routes: [...healthRoutes({ isReady: () => db.ping() })],
});
logger.info(
  {
    env: env.NODE_ENV,
    routes: routes.map((route) => `${route.method} ${route.path}`),
  },
  'API configuration loaded',
);

const running = await startServer({
  app,
  port: env.API_PORT,
  logger,
  // The pool closes after the last request has finished.
  onClose: () => db.close(),
});
installShutdownHandlers(running, logger);

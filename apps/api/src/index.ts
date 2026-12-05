import { createApp } from './app.js';
import { compose } from './compose.js';
import { createRateLimits } from './security/limits.js';
import { createSecurityAudit } from './security/security-audit.js';
import {
  createTokenVerifier,
  issuerFor,
  jwksUrlFor,
} from './auth/token-verifier.js';
import { loadEnv } from './config/env.js';
import { connectDatabase } from './db/connect.js';
import { createLogger } from './logging/logger.js';
import { createRepositories } from './repositories/index.js';
import { installShutdownHandlers, startServer } from './server.js';

// Fails fast (exit code 1) if the environment is invalid.
const env = loadEnv();
const logger = createLogger({ level: env.LOG_LEVEL });

// The pool connects lazily: the API starts even when the database is down, and `ready` says so (503).
const db = connectDatabase(env);

const repositories = createRepositories(db);
const verifier = createTokenVerifier({
  issuer: issuerFor(env.SUPABASE_URL),
  keys:
    env.SUPABASE_JWT_SECRET === undefined
      ? { kind: 'jwks', url: jwksUrlFor(env.SUPABASE_URL) }
      : { kind: 'secret', secret: env.SUPABASE_JWT_SECRET },
});

const limits = createRateLimits();
const audit = createSecurityAudit({
  sink: repositories.securityEvents,
  logger,
});
const { routes: routeDefinitions, guards } = compose({
  repositories,
  verifier,
  limits,
  audit,
  isReady: () => db.ping(),
});
const { app, routes } = createApp({
  logger,
  webOrigins: env.WEB_ORIGINS,
  requireHttps: env.REQUIRE_HTTPS,
  trustedProxies: env.TRUSTED_PROXIES,
  routes: routeDefinitions,
  guards,
});
// Counts of throttling events that were only aggregated are written once their minute is over.
const flushTimer = setInterval(() => void audit.flush(), 30_000);
flushTimer.unref();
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
  onClose: async () => {
    clearInterval(flushTimer);
    await audit.flush();
    await db.close();
  },
});
installShutdownHandlers(running, logger);

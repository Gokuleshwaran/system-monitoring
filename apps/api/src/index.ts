import { createApp } from './app.js';
import { dashboardGuards } from './auth/guards.js';
import {
  createTokenVerifier,
  issuerFor,
  jwksUrlFor,
} from './auth/token-verifier.js';
import { loadEnv } from './config/env.js';
import { connectDatabase } from './db/connect.js';
import { createLogger } from './logging/logger.js';
import { createRepositories } from './repositories/index.js';
import { agentGuard } from './auth/agent-guard.js';
import { enrollmentGuard } from './auth/enrollment-guard.js';
import { agentAdminRoutes } from './routes/agent-admin.js';
import { credentialRotationRoutes } from './routes/credential-rotation.js';
import { enrollRoutes } from './routes/enroll.js';
import { enrollmentTokenRoutes } from './routes/enrollment-tokens.js';
import { healthRoutes } from './routes/health.js';
import { meRoutes } from './routes/me.js';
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

const { app, routes } = createApp({
  logger,
  webOrigins: env.WEB_ORIGINS,
  routes: [
    ...healthRoutes({ isReady: () => db.ping() }),
    ...meRoutes(),
    ...enrollmentTokenRoutes({ tokens: repositories.enrollmentTokens }),
    ...enrollRoutes({ agents: repositories.agents }),
    ...agentAdminRoutes({ agents: repositories.agentAdmin }),
    ...credentialRotationRoutes({ agents: repositories.agents }),
  ],
  guards: {
    ...dashboardGuards({ verifier, profiles: repositories.profiles }),
    ...agentGuard({ agents: repositories.agents }),
    enrollment: enrollmentGuard(),
  },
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

// The Express application (E7-2): request id, security headers, request logging, the contract-declared routes
// behind their guards, a problem+json 404 and the central error handler. Built from injected parts, so a test can
// run the real app with fakes and the server file only has to listen.
import express from 'express';
import type { Express, RequestHandler } from 'express';
import { corsFor } from './http/cors.js';
import { errorHandler, notFound } from './http/errors.js';
import { requestId } from './http/request-id.js';
import { RouteRegistry } from './http/routes.js';
import type { Guards, RouteDefinition, RouteInfo } from './http/routes.js';
import type { Logger } from './logging/logger.js';

export interface AppDeps {
  readonly logger: Logger;
  /** Exact browser origins allowed to call the dashboard routes (`WEB_ORIGINS`). */
  readonly webOrigins: readonly string[];
  readonly routes: readonly RouteDefinition[];
  /** Guard implementations; `public` is always available. Mounting fails when a route needs one that is missing. */
  readonly guards?: Guards;
}

export interface BuiltApp {
  readonly app: Express;
  /** Every route that is served and the guard in front of it. */
  readonly routes: readonly RouteInfo[];
}

const publicGuard: RequestHandler = (_req, _res, next) => {
  next();
};

const securityHeaders: RequestHandler = (_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  next();
};

function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      const fields = {
        request_id: req.id,
        method: req.method,
        // The route pattern, never the raw path or the query: a scanner's URL is not ours to log.
        route:
          typeof req.route?.path === 'string' ? req.route.path : 'unmatched',
        status: res.statusCode,
        duration_ms: Math.round(durationMs * 10) / 10,
      };
      if (res.statusCode >= 500) logger.error(fields, 'Request completed');
      else logger.info(fields, 'Request completed');
    });
    next();
  };
}

export function createApp(deps: AppDeps): BuiltApp {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');

  app.use(requestId());
  app.use(securityHeaders);
  app.use(requestLogger(deps.logger));

  const registry = new RouteRegistry();
  for (const route of deps.routes) registry.add(route);
  registry.mount(app, {
    guards: { public: publicGuard, ...deps.guards },
    cors: corsFor(deps.webOrigins),
  });

  app.use(notFound());
  app.use(errorHandler(deps.logger));
  return { app, routes: registry.list() };
}

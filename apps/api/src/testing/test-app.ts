// Runs the real application on an ephemeral port for tests, with a capturing logger. Requests go through Node's
// `fetch`, so the tests see exactly what a client sees (headers, problem documents, closed connections).
import type { RouteDefinition, Guards } from '../http/routes.js';
import { createApp } from '../app.js';
import { createCapturingLogger } from '../logging/logger.js';
import { startServer } from '../server.js';
import type { RunningServer } from '../server.js';

export interface TestApp {
  readonly url: string;
  readonly lines: Array<Record<string, unknown>>;
  readonly running: RunningServer;
  readonly routes: ReturnType<typeof createApp>['routes'];
  close(): Promise<void>;
}

export async function startTestApp(options: {
  routes: readonly RouteDefinition[];
  guards?: Guards;
  webOrigins?: readonly string[];
  requireHttps?: boolean;
  trustedProxies?: readonly string[];
  graceMs?: number;
  onClose?: () => Promise<void> | void;
}): Promise<TestApp> {
  const { logger, lines } = createCapturingLogger();
  const built = createApp({
    logger,
    webOrigins: options.webOrigins ?? [],
    ...(options.requireHttps === undefined
      ? {}
      : { requireHttps: options.requireHttps }),
    ...(options.trustedProxies === undefined
      ? {}
      : { trustedProxies: options.trustedProxies }),
    routes: options.routes,
    ...(options.guards === undefined ? {} : { guards: options.guards }),
  });
  const running = await startServer({
    app: built.app,
    port: 0,
    host: '127.0.0.1',
    logger,
    ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
    ...(options.onClose === undefined ? {} : { onClose: options.onClose }),
  });
  return {
    url: `http://127.0.0.1:${running.port}`,
    lines,
    running,
    routes: built.routes,
    close: () => running.close(),
  };
}

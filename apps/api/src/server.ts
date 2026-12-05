// Listening and shutting down (E7-2). Shutdown stops accepting connections, lets requests in flight finish for up
// to the grace period (10 seconds by default), then closes what is left and runs the close hooks (the database
// pool, from E7-3). A request cannot hold a connection open for ever: slow bodies and headers are cut off.
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import type { Logger } from './logging/logger.js';

export const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 15_000;

export interface StartOptions {
  readonly app: Express;
  readonly port: number;
  readonly host?: string;
  readonly logger: Logger;
  readonly graceMs?: number;
  /** Runs once after the server has closed (for example, closing the database pool). */
  readonly onClose?: () => Promise<void> | void;
}

export interface RunningServer {
  readonly port: number;
  readonly server: Server;
  /** Stops accepting, waits for requests in flight up to the grace period, closes the rest. Safe to call twice. */
  close(): Promise<void>;
}

export function startServer(options: StartOptions): Promise<RunningServer> {
  const { app, logger } = options;
  const graceMs = options.graceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  return new Promise((resolve, reject) => {
    const onListening = (): void => {
      const port = (server.address() as AddressInfo).port;
      logger.info({ port }, 'API listening');
      let closing: Promise<void> | undefined;
      const close = (): Promise<void> => {
        closing ??= new Promise<void>((done) => {
          let forced = false;
          const timer = setTimeout(() => {
            forced = true;
            logger.warn(
              { grace_ms: graceMs },
              'Shutdown grace period over; closing connections',
            );
            server.closeAllConnections();
          }, graceMs);
          server.close(() => {
            clearTimeout(timer);
            // A hook that throws (even synchronously) must not stop the shutdown from finishing.
            void Promise.resolve()
              .then(() => options.onClose?.())
              .catch((error: unknown) => {
                logger.error({ error }, 'A close hook failed');
              })
              .finally(() => {
                logger.info({ forced }, 'API stopped');
                done();
              });
          });
          // Idle keep-alive connections would otherwise hold close() open until they time out.
          server.closeIdleConnections();
        });
        return closing;
      };
      resolve({ port, server, close });
    };
    const server =
      options.host === undefined
        ? app.listen(options.port, onListening)
        : app.listen(options.port, options.host, onListening);
    server.requestTimeout = REQUEST_TIMEOUT_MS;
    server.headersTimeout = HEADERS_TIMEOUT_MS;
    server.once('error', reject);
  });
}

/** Where signals come from; the process in production, a plain emitter in tests. */
export interface SignalSource {
  on(
    signal: NodeJS.Signals,
    handler: (signal: NodeJS.Signals) => void,
  ): unknown;
  off(
    signal: NodeJS.Signals,
    handler: (signal: NodeJS.Signals) => void,
  ): unknown;
}

/** Closes on SIGINT or SIGTERM; a second signal exits at once. Returns a function that removes the handlers. */
export function installShutdownHandlers(
  running: RunningServer,
  logger: Logger,
  exit: (code: number) => void = (code) => process.exit(code),
  signals: SignalSource = process,
): () => void {
  let signalled = false;
  const handler = (signal: NodeJS.Signals): void => {
    if (signalled) {
      logger.warn({ signal }, 'Second signal: exiting now');
      exit(1);
      return;
    }
    signalled = true;
    logger.info({ signal }, 'Shutting down');
    void running.close().then(() => exit(0));
  };
  signals.on('SIGINT', handler);
  signals.on('SIGTERM', handler);
  return () => {
    signals.off('SIGINT', handler);
    signals.off('SIGTERM', handler);
  };
}

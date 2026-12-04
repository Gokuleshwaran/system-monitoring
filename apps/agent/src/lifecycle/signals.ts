import type { Agent } from './agent.js';
import type { Logger } from '../logging/types.js';

export const SHUTDOWN_TIMEOUT_MS = 5000;

/** The parts of `process` the shutdown handler uses, so tests can drive it without real signals. */
export interface SignalHost {
  on(signal: string, listener: () => void): unknown;
  exit(code: number): void;
}

export interface ShutdownOptions {
  readonly host?: SignalHost;
  readonly timeoutMs?: number;
  readonly signals?: readonly string[];
}

// SIGBREAK is what Windows sends for Ctrl+Break; the Windows service stop signal is handled in E10.
const DEFAULT_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGBREAK'];

/**
 * Stops the agent on a termination signal and exits with code 0 once everything has stopped (E4-2, AC2).
 * If stopping takes longer than the timeout, the process exits with code 1 so it never hangs. A second
 * signal while stopping is ignored.
 */
export function installShutdownHandlers(
  agent: Agent,
  logger: Logger,
  options: ShutdownOptions = {},
): void {
  const host = options.host ?? (process as unknown as SignalHost);
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  let shuttingDown = false;

  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log('info', 'lifecycle', 'Shutdown requested', { signal });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      timer.unref();
    });
    void Promise.race([agent.stop().then(() => 'stopped' as const), deadline])
      .catch(() => 'failed' as const)
      .then((outcome) => {
        // No timer may outlive shutdown (E4-2 AC2).
        clearTimeout(timer);
        if (outcome === 'stopped') {
          host.exit(0);
          return;
        }
        logger.log('error', 'lifecycle', 'Shutdown did not finish in time', {
          outcome,
        });
        host.exit(1);
      });
  };

  for (const signal of options.signals ?? DEFAULT_SIGNALS) {
    host.on(signal, () => shutdown(signal));
  }
}

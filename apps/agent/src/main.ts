import { loadEnv } from './config/env.js';
import type { Logger } from './logging/types.js';
import { installShutdownHandlers } from './lifecycle/signals.js';
import { startAgent } from './lifecycle/start.js';

// Temporary stderr logger: the structured, redacting, rotating logger replaces it in E4-4.
const stderrLogger: Logger = {
  log(level, component, message, fields) {
    process.stderr.write(
      `${JSON.stringify({ time: new Date().toISOString(), level, component, message, ...fields })}\n`,
    );
  },
};

/** Starts the agent. Exits with code 1 and a clear message on an unsupported Node.js version or platform. */
export function main(): void {
  let agent;
  try {
    agent = startAgent({ logger: stderrLogger });
  } catch (error) {
    stderrLogger.log(
      'error',
      'lifecycle',
      error instanceof Error ? error.message : 'Agent failed to start',
    );
    process.exit(1);
  }

  // Fails fast (exit code 1) if the environment is invalid.
  const env = loadEnv();
  stderrLogger.log('info', 'lifecycle', 'Configuration loaded', {
    logLevel: env.LOG_LEVEL,
  });

  // Keeps the process alive until the scheduler (E4-5) owns the timers; it is stopped on shutdown.
  const keepAlive = setInterval(() => undefined, 60_000);
  agent.onStop(() => clearInterval(keepAlive));
  installShutdownHandlers(agent, stderrLogger);
}

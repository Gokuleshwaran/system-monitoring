import { networkInterfaces } from 'node:os';
import { loadAgentConfigOrExit } from './config/agent-config.js';
import { loadEnv, loadLogEnv } from './config/env.js';
import { resolveInterfaceOverride } from './config/interface-override.js';
import { buildDiagnostics } from './diagnostics.js';
import { installShutdownHandlers } from './lifecycle/signals.js';
import { startAgent } from './lifecycle/start.js';
import { createAgentLogger } from './logging/index.js';
import { createCollectorTasks } from './scheduler/collector-tasks.js';
import { Scheduler } from './scheduler/scheduler.js';

const USAGE = 'usage: agent [diagnostics]';

/**
 * Starts the agent, or prints the read-only diagnostics report with `diagnostics`. Exits with code 1 and a
 * clear message on an unsupported Node.js version, platform or configuration.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  const command = argv[0];
  if (command !== undefined && command !== 'diagnostics') {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  const diagnosticsOnly = command === 'diagnostics';

  // `diagnostics` never writes a log file and needs no API URL.
  const { logger, capBytes } = createAgentLogger(loadLogEnv(), {
    fileLogging: !diagnosticsOnly,
  });

  let agent;
  try {
    agent = startAgent({ logger });
  } catch (error) {
    logger.log(
      'error',
      'lifecycle',
      error instanceof Error ? error.message : 'Agent failed to start',
    );
    process.exit(1);
  }

  // Defaults, then the optional config file, then the environment; exits non-zero on any invalid value.
  const { config, fileLoaded } = loadAgentConfigOrExit();

  if (diagnosticsOnly) {
    const report = await buildDiagnostics({
      agent,
      config,
      configFileLoaded: fileLoaded,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  // Fails fast (exit code 1) if the environment is invalid.
  const env = loadEnv();
  const interfaceName = resolveInterfaceOverride(
    config.network_interface_override,
    networkInterfaces(),
    (message) => logger.log('warn', 'config', message),
  );
  logger.log('info', 'config', 'Agent configuration ready', {
    intervals_s: config.intervals_s,
    top_n: config.top_n,
    networkInterfaceOverride: interfaceName,
    logLevel: env.LOG_LEVEL,
    logCapBytes: capBytes,
  });

  // One timer per collector on its group's interval. Results go to the normalizer (E4-7) and then the queue
  // (E5); until then they are only counted in the debug log.
  const scheduler = new Scheduler({ logger });
  for (const task of createCollectorTasks(
    agent,
    () => config,
    (result) =>
      logger.log('debug', 'collector', 'Sample collected', {
        collector: result.collectorId,
        sample_time: result.sampleTime.toISOString(),
        status: result.result.status,
      }),
  )) {
    scheduler.add(task);
  }
  scheduler.start();
  agent.onStop(() => scheduler.stop());

  // Keeps the process alive when no collector is registered yet; the heartbeat loop (E5) replaces it.
  const keepAlive = setInterval(() => undefined, 60_000);
  agent.onStop(() => clearInterval(keepAlive));
  agent.onStop(() => logger.close());
  installShutdownHandlers(agent, logger);
}

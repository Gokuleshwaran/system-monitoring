import { loadAdapter } from '../collectors/index.js';
import type { Logger } from '../logging/types.js';
import { Agent } from './agent.js';
import { assertNodeVersion } from './node-version.js';
import { selectPlatform } from './platform.js';

export interface StartOptions {
  readonly logger: Logger;
  /** Overrides for tests; they default to the running process. */
  readonly platform?: string;
  readonly nodeVersion?: string;
}

/**
 * Checks the runtime, selects the platform adapter and builds the agent. Throws `UnsupportedNodeVersionError`
 * or `UnsupportedPlatformError` with a clear message; `main` turns those into a non-zero exit.
 */
export function startAgent(options: StartOptions): Agent {
  assertNodeVersion(options.nodeVersion);
  const platform = selectPlatform(options.platform);
  const agent = new Agent(loadAdapter(platform), options.logger);
  // Long-lived helpers (PowerShell host, nvidia-smi) are stopped with the agent.
  const { close } = agent.adapter;
  if (close) agent.onStop(() => close());
  options.logger.log('info', 'lifecycle', 'Agent started', {
    platform,
    collectors: agent.collectors.map((collector) => collector.id),
  });
  return agent;
}

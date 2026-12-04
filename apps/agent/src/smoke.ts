// The smoke run (E4-16): runs the real collectors on this host for a fixed time at the configured intervals and
// checks that they work, for CI on real Linux and Windows machines and for a quick local check. It sends
// nothing anywhere and writes no file. A run fails if a collector reports an error, a sample was rejected or
// dropped, or an expected kind of output never appeared. A metric the host does not have (no NVIDIA GPU) is
// "unsupported" and is not a failure.
import type { AgentConfig } from '@smd/api-contracts';
import type { Assembled } from './assemble/assembler.js';
import { startCollection } from './collection.js';
import type { Agent } from './lifecycle/agent.js';
import type { Logger } from './logging/types.js';

export interface SmokeReport {
  readonly seconds: number;
  readonly outputs: Record<Assembled['kind'], number>;
  readonly results: Record<string, Record<string, number>>;
  readonly normalizer: { droppedSamples: number; rejectedFields: number };
  readonly capabilities: Record<string, unknown>;
  readonly failures: string[];
  readonly passed: boolean;
}

const EMPTY_OUTPUTS: Record<Assembled['kind'], number> = {
  fast: 0,
  slow: 0,
  devices: 0,
  top: 0,
  inventory: 0,
  system: 0,
};

export async function runSmoke(options: {
  readonly agent: Agent;
  readonly logger: Logger;
  readonly config: AgentConfig;
  readonly seconds: number;
  /** Replaces the wait (tests). */
  readonly wait?: (ms: number) => Promise<void>;
}): Promise<SmokeReport> {
  const outputs = { ...EMPTY_OUTPUTS };
  const { assembler } = startCollection({
    agent: options.agent,
    logger: options.logger,
    getConfig: () => options.config,
    emit: (output) => {
      outputs[output.kind] += 1;
    },
  });
  const wait =
    options.wait ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  await wait(options.seconds * 1000);
  await options.agent.stop();

  const stats = assembler.normalizer.stats();
  const results = assembler.resultCounts();
  const failures: string[] = [];

  // At the default 2 s interval a 60 s run produces about 30 fast samples; allow for the first (rate-less)
  // readings and for scheduling jitter.
  const expectedFast = Math.floor(
    options.seconds / options.config.intervals_s.cpu_mem,
  );
  if (outputs.fast < Math.max(1, Math.floor(expectedFast * 0.7))) {
    failures.push(
      `only ${outputs.fast} fast samples, expected about ${expectedFast}`,
    );
  }
  for (const kind of ['slow', 'top', 'inventory', 'system'] as const) {
    if (outputs[kind] < 1) failures.push(`no ${kind} output`);
  }
  if (
    options.seconds >= options.config.intervals_s.device &&
    outputs.devices < 1
  ) {
    failures.push('no devices output');
  }
  for (const [role, counts] of Object.entries(results)) {
    if ((counts['error'] ?? 0) > 0) {
      failures.push(
        `collector role ${role} reported errors (${counts['error']})`,
      );
    }
    if ((counts['permission_denied'] ?? 0) > 0 && role !== 'gpu') {
      failures.push(`collector role ${role} was denied access`);
    }
  }
  if (stats.droppedSamples > 0)
    failures.push(`${stats.droppedSamples} samples failed the contract check`);
  if (stats.rejectedFields > 0)
    failures.push(`${stats.rejectedFields} values were out of range`);

  return {
    seconds: options.seconds,
    outputs,
    results,
    normalizer: {
      droppedSamples: stats.droppedSamples,
      rejectedFields: stats.rejectedFields,
    },
    capabilities: assembler.capabilities.snapshot(),
    failures,
    passed: failures.length === 0,
  };
}

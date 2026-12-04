// Connects the collectors to the scheduler: each collector runs on the interval of its group, read from the
// current configuration at every cycle (E4-5).
import type { AgentConfig } from '@smd/api-contracts';
import type {
  Collector,
  CollectorGroup,
  CollectorResult,
} from '../collectors/types.js';
import type { Agent } from '../lifecycle/agent.js';
import type { ScheduledTask } from './scheduler.js';

/** One finished collection: which collector, when it was sampled (UTC, taken when the run started) and the result. */
export interface CollectionResult {
  readonly collectorId: string;
  readonly group: CollectorGroup;
  readonly sampleTime: Date;
  readonly result: CollectorResult<unknown>;
}

/** The approved schedule: CPU/RAM, slow scalars, per-device detail, top processes, inventory; `system` runs once. */
export function intervalSecondsFor(
  group: CollectorGroup,
  intervals: AgentConfig['intervals_s'],
): number | null {
  switch (group) {
    case 'fast':
      return intervals.cpu_mem;
    case 'slow':
      return intervals.slow;
    case 'devices':
      return intervals.device;
    case 'top_processes':
      return intervals.top_process;
    case 'inventory':
      return intervals.inventory;
    case 'system':
      return null;
  }
}

/**
 * One task per collector. `getConfig` is called every cycle, so replacing the configuration (the heartbeat
 * does this in E5) changes the next interval without a restart. Results are delivered to `onResult` unless
 * the agent is shutting down.
 */
export function createCollectorTasks(
  agent: Agent,
  getConfig: () => AgentConfig,
  onResult: (result: CollectionResult) => void,
): ScheduledTask[] {
  return agent.collectors.map((collector: Collector) => ({
    id: collector.id,
    intervalMs: () => {
      const seconds = intervalSecondsFor(
        collector.group,
        getConfig().intervals_s,
      );
      return seconds === null ? null : seconds * 1000;
    },
    async run({ sampleTime, signal }) {
      const result = await agent.runCollector(collector);
      if (signal.aborted) return;
      onResult({
        collectorId: collector.id,
        group: collector.group,
        sampleTime,
        result,
      });
    },
  }));
}

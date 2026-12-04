// Connects the collectors to the scheduler (E4-5, E4-16): one task per metric group, on the interval of that
// group, read from the current configuration at every cycle. All collectors of a group run together and
// share one sample time, so a sample is built from readings taken at the same moment. A collector that does
// not answer within the group's interval is reported as unavailable for this cycle (its own metrics become
// null; the others are unaffected) and is not started again until it has finished.
import type { AgentConfig } from '@smd/api-contracts';
import type {
  Collector,
  CollectorGroup,
  CollectorResult,
} from '../collectors/types.js';
import { unavailable } from '../collectors/types.js';
import type { Agent } from '../lifecycle/agent.js';
import type { ScheduledTask } from './scheduler.js';

/** The results of one run of a group: every collector of the group, with the run's sample time. */
export interface GroupResult {
  readonly group: CollectorGroup;
  /** UTC wall-clock reading when the run started. */
  readonly sampleTime: Date;
  /** Monotonic milliseconds at the start of the run; rates are computed from this, not from `sampleTime`. */
  readonly monotonicMs: number;
  readonly results: ReadonlyMap<string, CollectorResult<unknown>>;
}

/** The longest a collector of a run-once group may take. */
const SYSTEM_TIMEOUT_MS = 10_000;
/** A collector never gets less than this, even at the fastest interval. */
const MIN_COLLECTOR_TIMEOUT_MS = 10_000;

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

export interface CollectorTaskOptions {
  /** Replaces the timer used to time collectors out (tests). */
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

/**
 * One task per group that has collectors. `getConfig` is called every cycle, so replacing the configuration
 * (the heartbeat does this in E5) changes the next interval without a restart. Results are delivered to
 * `onResult` unless the agent is shutting down.
 */
export function createCollectorTasks(
  agent: Agent,
  getConfig: () => AgentConfig,
  onResult: (result: GroupResult) => void,
  options: CollectorTaskOptions = {},
): ScheduledTask[] {
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer =
    options.clearTimer ??
    ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const inFlight = new Set<string>();

  const groups = new Map<CollectorGroup, Collector[]>();
  for (const collector of agent.collectors) {
    const list = groups.get(collector.group) ?? [];
    list.push(collector);
    groups.set(collector.group, list);
  }

  const runOne = (
    collector: Collector,
    timeoutMs: number,
  ): Promise<CollectorResult<unknown>> => {
    if (inFlight.has(collector.id)) {
      return Promise.resolve(unavailable('error', 'previous run still going'));
    }
    inFlight.add(collector.id);
    const run = agent
      .runCollector(collector)
      .finally(() => inFlight.delete(collector.id));
    return new Promise((resolve) => {
      const timer = setTimer(
        () => resolve(unavailable('error', 'timed out')),
        timeoutMs,
      );
      void run.then((result) => {
        clearTimer(timer);
        resolve(result);
      });
    });
  };

  return [...groups].map(([group, collectors]) => ({
    id: `group.${group}`,
    intervalMs: () => {
      const seconds = intervalSecondsFor(group, getConfig().intervals_s);
      return seconds === null ? null : seconds * 1000;
    },
    async run({ sampleTime, monotonicMs, signal }) {
      const seconds = intervalSecondsFor(group, getConfig().intervals_s);
      const timeoutMs =
        seconds === null
          ? SYSTEM_TIMEOUT_MS
          : Math.max(MIN_COLLECTOR_TIMEOUT_MS, seconds * 1000);
      const entries = await Promise.all(
        collectors.map(
          async (collector) =>
            [collector.id, await runOne(collector, timeoutMs)] as const,
        ),
      );
      if (signal.aborted) return;
      onResult({ group, sampleTime, monotonicMs, results: new Map(entries) });
    },
  }));
}

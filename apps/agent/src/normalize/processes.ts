// Process normalization (E4-14, E4-15): raw process lists in, contract snapshots out. CPU percent comes from
// the change in cumulative CPU time between two readings of the same process (pid plus start time, because
// pids are reused); the first sight of a process has no CPU value (null, never 0). Names are cut to the
// contract limit, lists to `top_n` and the inventory to its maximum, and every output is checked against the
// E3-7 schemas, so what is sent can never hold a command line, environment, user or path.
import { inventoryProcessSchema, topSnapshotSchema } from '@smd/api-contracts';
import type { InventoryProcess, TopSnapshot } from '@smd/api-contracts';
import {
  MAX_INVENTORY_PROCESSES,
  MAX_PROCESS_NAME_LENGTH,
  MAX_TOP_LIST_ENTRIES,
} from '@smd/shared-types';
import type { CollectorResult } from '../collectors/types.js';
import type { Logger } from '../logging/types.js';
import { CounterRates } from './rates.js';
import type { RawProcess } from './raw.js';

interface Entry {
  readonly pid: number;
  readonly name: string;
  readonly cpu_pct: number | null;
  readonly mem_bytes: number | null;
  readonly started_at: string | null;
}

export interface ProcessStats {
  /** Processes dropped because they were invalid or over the inventory limit. */
  readonly dropped: number;
}

export class ProcessNormalizer {
  private readonly rates = new CounterRates();
  private dropped = 0;

  constructor(private readonly logger: Logger) {}

  stats(): ProcessStats {
    return { dropped: this.dropped };
  }

  private entries(processes: readonly RawProcess[], atMs: number): Entry[] {
    const seen = new Set<string>();
    const entries: Entry[] = [];
    for (const process of processes) {
      const name = process.name.slice(0, MAX_PROCESS_NAME_LENGTH);
      if (!Number.isInteger(process.pid) || process.pid < 1 || name === '') {
        this.dropped += 1;
        continue;
      }
      const key = `proc:${process.pid}:${process.startedAtMs ?? 'unknown'}`;
      seen.add(key);
      let cpu: number | null = null;
      if (
        process.cpuSeconds !== null &&
        Number.isFinite(process.cpuSeconds) &&
        process.cpuSeconds >= 0
      ) {
        // The counter is in milliseconds, so ms per second / 10 = percent of one core (100 = one full core).
        const rate = this.rates.rate(key, process.cpuSeconds * 1000, atMs);
        cpu = rate === null ? null : Math.round(rate) / 10;
      }
      const mem =
        process.memBytes !== null &&
        Number.isFinite(process.memBytes) &&
        process.memBytes >= 0
          ? Math.round(process.memBytes)
          : null;
      const started =
        process.startedAtMs !== null && Number.isFinite(process.startedAtMs)
          ? new Date(process.startedAtMs)
          : null;
      entries.push({
        pid: process.pid,
        name,
        cpu_pct: cpu,
        mem_bytes: mem,
        started_at:
          started !== null && !Number.isNaN(started.getTime())
            ? started.toISOString()
            : null,
      });
    }
    this.rates.prune('proc:', seen);
    return entries;
  }

  /**
   * The top-process snapshot: the busiest processes by CPU (only those with a CPU value, so the first
   * reading has an empty CPU list) and the largest by memory. `undefined` when the list is unavailable.
   */
  top(
    sampleTime: Date,
    result: CollectorResult<readonly RawProcess[]>,
    topN: number,
    monotonicMs?: number,
  ): TopSnapshot | undefined {
    if (result.status !== 'ok') return undefined;
    const at = sampleTime.getTime();
    if (Number.isNaN(at)) return undefined;
    const limit = Math.max(1, Math.min(topN, MAX_TOP_LIST_ENTRIES));
    const entries = this.entries(result.value, monotonicMs ?? at);
    const toTop = (e: Entry) => ({
      pid: e.pid,
      name: e.name,
      cpu_pct: e.cpu_pct,
      mem_bytes: e.mem_bytes,
    });
    const byCpu = entries
      .filter((e) => e.cpu_pct !== null)
      .sort((a, b) => (b.cpu_pct ?? 0) - (a.cpu_pct ?? 0) || a.pid - b.pid)
      .slice(0, limit)
      .map(toTop);
    const byMemory = entries
      .filter((e) => e.mem_bytes !== null)
      .sort((a, b) => (b.mem_bytes ?? 0) - (a.mem_bytes ?? 0) || a.pid - b.pid)
      .slice(0, limit)
      .map(toTop);
    const snapshot = {
      sample_time: sampleTime.toISOString(),
      by_cpu: byCpu,
      by_memory: byMemory,
    };
    const parsed = topSnapshotSchema.safeParse(snapshot);
    if (!parsed.success) {
      this.dropped += 1;
      this.logger.log(
        'error',
        'normalizer',
        'Dropped a top-process snapshot that failed the contract check',
        {
          fields: parsed.error.issues.map(
            (issue) => issue.path.join('.') || '$',
          ),
        },
      );
      return undefined;
    }
    return parsed.data;
  }

  /**
   * The full inventory. Above the contract maximum the processes using the most memory are kept and the cut
   * is logged. Entries that fail the contract check are dropped and counted. `undefined` when unavailable.
   */
  inventory(
    capturedAt: Date,
    result: CollectorResult<readonly RawProcess[]>,
    monotonicMs?: number,
  ): InventoryProcess[] | undefined {
    if (result.status !== 'ok') return undefined;
    const at = capturedAt.getTime();
    if (Number.isNaN(at)) return undefined;
    let entries = this.entries(result.value, monotonicMs ?? at);
    if (entries.length > MAX_INVENTORY_PROCESSES) {
      this.dropped += entries.length - MAX_INVENTORY_PROCESSES;
      this.logger.log(
        'warn',
        'normalizer',
        'Process inventory cut to the contract maximum',
        {
          found: entries.length,
          kept: MAX_INVENTORY_PROCESSES,
        },
      );
      entries = entries
        .sort(
          (a, b) => (b.mem_bytes ?? -1) - (a.mem_bytes ?? -1) || a.pid - b.pid,
        )
        .slice(0, MAX_INVENTORY_PROCESSES);
    }
    const out: InventoryProcess[] = [];
    for (const entry of entries.sort((a, b) => a.pid - b.pid)) {
      const parsed = inventoryProcessSchema.safeParse(entry);
      if (parsed.success) out.push(parsed.data);
      else this.dropped += 1;
    }
    return out;
  }
}

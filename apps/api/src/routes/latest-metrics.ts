// D3 `GET /api/v1/machines/{ip}/metrics/latest` (E7-9): the newest values of one machine, read only, viewer and
// admin. An unavailable metric is `null` and its group says `available: false`; the response is checked against its
// own contract before it is sent, so a mapping mistake is a 500 of ours and never a wrong number for the caller.
// Freshness is carried by each group's `sampled_at` (and by `status` and `last_sample_at` of D1 and D2).
import {
  latestMetricsContract,
  latestMetricsSchema,
  machinePathParamsSchema,
} from '@smd/api-contracts';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type {
  LatestMetricsRepository,
  LatestMetricsView,
} from '../repositories/latest-metrics.js';

const NONE = { available: false, sampled_at: null } as const;

/** Maps the repository view to the wire shape (snake_case, ISO timestamps, empty groups all null). */
export function toLatestMetricsResponse(view: LatestMetricsView) {
  const { cpu, memory, gpu, disk, network } = view;
  return {
    machine_ip: view.ip,
    cpu: cpu.available
      ? {
          available: true,
          sampled_at: cpu.sampledAt.toISOString(),
          cpu_pct: cpu.cpuPct,
          cpu_user_pct: cpu.cpuUserPct,
          cpu_system_pct: cpu.cpuSystemPct,
          load_avg_1: cpu.loadAvg1,
        }
      : {
          ...NONE,
          cpu_pct: null,
          cpu_user_pct: null,
          cpu_system_pct: null,
          load_avg_1: null,
        },
    memory: memory.available
      ? {
          available: true,
          sampled_at: memory.sampledAt.toISOString(),
          used_bytes: memory.usedBytes,
          total_bytes: memory.totalBytes,
          used_pct: memory.usedPct,
          swap_used_bytes: memory.swapUsedBytes,
        }
      : {
          ...NONE,
          used_bytes: null,
          total_bytes: null,
          used_pct: null,
          swap_used_bytes: null,
        },
    gpu: gpu.available
      ? {
          available: true,
          sampled_at: gpu.sampledAt.toISOString(),
          util_pct: gpu.utilPct,
          mem_used_bytes: gpu.memUsedBytes,
          temp_c: gpu.tempC,
          power_w: gpu.powerW,
        }
      : {
          ...NONE,
          util_pct: null,
          mem_used_bytes: null,
          temp_c: null,
          power_w: null,
        },
    disk: disk.available
      ? {
          available: true,
          sampled_at: disk.sampledAt.toISOString(),
          read_bps: disk.readBps,
          write_bps: disk.writeBps,
          used_pct_max: disk.usedPctMax,
          volumes: disk.volumes.map((v) => ({
            device: v.device,
            used_bytes: v.usedBytes,
            total_bytes: v.totalBytes,
            read_bps: v.readBps,
            write_bps: v.writeBps,
          })),
        }
      : {
          ...NONE,
          read_bps: null,
          write_bps: null,
          used_pct_max: null,
          volumes: [],
        },
    network: network.available
      ? {
          available: true,
          sampled_at: network.sampledAt.toISOString(),
          rx_bps: network.rxBps,
          tx_bps: network.txBps,
          interfaces: network.interfaces.map((i) => ({
            device: i.device,
            rx_bps: i.rxBps,
            tx_bps: i.txBps,
          })),
        }
      : { ...NONE, rx_bps: null, tx_bps: null, interfaces: [] },
    gpus: view.gpus.map((g) => ({
      device: g.device,
      util_pct: g.utilPct,
      mem_used_bytes: g.memUsedBytes,
      temp_c: g.tempC,
    })),
  };
}

export function latestMetricsRoutes(deps: {
  readonly latest: LatestMetricsRepository;
}): RouteDefinition[] {
  return [
    defineRoute({
      contract: latestMetricsContract,
      handler: async (req, res) => {
        const { ip } = parseInput(machinePathParamsSchema, req.params);
        const view = await deps.latest.latest(ip);
        if (view === null) throw new ApiError('machine_not_found');
        res.json(latestMetricsSchema.parse(toLatestMetricsResponse(view)));
      },
    }),
  ];
}

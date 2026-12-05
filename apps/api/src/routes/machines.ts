// D1 `GET /api/v1/machines` and D2 `GET /api/v1/machines/{ip}` (E7-5): the machine registry as the dashboard reads
// it. Read only, viewer and admin. There is no route that creates, renames, merges or deletes a machine: the IP is
// the identity and a new IP is a new record (CLAUDE.md section 4). Responses are built from `agent_ip_history`
// without ever exposing an agent id or credential data.
import {
  machineDetailContract,
  machineDetailSchema,
  machineListContract,
  machineListQuerySchema,
  machineListResponseSchema,
  machinePathParamsSchema,
} from '@smd/api-contracts';
import { decodeMachineCursor, encodeMachineCursor } from '../http/cursor.js';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type {
  MachineDetailEntry,
  MachineListEntry,
  MachineRepository,
} from '../repositories/machines.js';

function iso(date: Date | null): string | null {
  return date === null ? null : date.toISOString();
}

function toItem(entry: MachineListEntry) {
  return {
    ip: entry.ip,
    hostname: entry.hostname,
    os_family: entry.osFamily,
    status: entry.status,
    first_seen_at: entry.firstSeenAt.toISOString(),
    last_heartbeat_at: iso(entry.lastHeartbeatAt),
    last_sample_at: iso(entry.lastSampleAt),
    summary: {
      cpu_pct: entry.cpuPct,
      mem_used_pct: entry.memUsedPct,
      disk_used_pct_max: entry.diskUsedPctMax,
      gpu_util_pct: entry.gpuUtilPct,
      open_alerts: entry.openAlerts,
    },
    agent_state: entry.agentState,
  };
}

function toDetail(entry: MachineDetailEntry) {
  return {
    ...toItem(entry),
    os_version: entry.osVersion,
    arch: entry.arch,
    cpu_model: entry.cpuModel,
    cpu_logical_cores: entry.cpuLogicalCores,
    ram_total_bytes: entry.ramTotalBytes,
    is_vm: entry.isVm,
    capabilities: {
      gpu_status: entry.capabilities.gpuStatus,
      gpu_vendor: entry.capabilities.gpuVendor,
      gpu_count: entry.capabilities.gpuCount,
      gpu_driver_version: entry.capabilities.gpuDriverVersion,
      has_load_average: entry.capabilities.hasLoadAverage,
      detected_at: iso(entry.capabilities.detectedAt),
    },
    replaced_by_ip: entry.replacedByIp,
    ip_history: entry.ipHistory.map((h) => ({
      assigned_at: h.assignedAt.toISOString(),
      ended_at: iso(h.endedAt),
      reason: h.reason,
      previous_ip: h.previousIp,
    })),
  };
}

export function machineRoutes(deps: {
  readonly machines: MachineRepository;
}): RouteDefinition[] {
  const { machines } = deps;
  return [
    defineRoute({
      contract: machineListContract,
      handler: async (req, res) => {
        const query = parseInput(machineListQuerySchema, req.query);
        const after =
          query.cursor === undefined
            ? null
            : decodeMachineCursor(query.cursor, {
                sort: query.sort,
                order: query.order,
              });
        const rows = await machines.list({
          status: query.status ?? null,
          osFamily: query.os_family ?? null,
          q: query.q ?? null,
          sort: query.sort,
          order: query.order,
          after,
          limit: query.limit + 1,
        });
        const page = rows.slice(0, query.limit);
        const last = page[page.length - 1];
        res.json(
          machineListResponseSchema.parse({
            items: page.map(toItem),
            next_cursor:
              rows.length > query.limit && last !== undefined
                ? encodeMachineCursor({
                    sort: query.sort,
                    order: query.order,
                    value: last.cursorValue,
                    ip: last.ip,
                  })
                : null,
          }),
        );
      },
    }),

    defineRoute({
      contract: machineDetailContract,
      handler: async (req, res) => {
        const { ip } = parseInput(machinePathParamsSchema, req.params);
        const entry = await machines.detail(ip);
        if (entry === null) throw new ApiError('machine_not_found');
        res.json(machineDetailSchema.parse(toDetail(entry)));
      },
    }),
  ];
}

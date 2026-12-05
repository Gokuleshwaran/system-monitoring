// D5 `GET /api/v1/machines/{ip}/processes/top` and D6 `GET /api/v1/machines/{ip}/processes/inventory` (E7-11): the
// process explorer, read only, viewer and admin. An unknown IP is `404 machine_not_found`; a registered machine
// that has sent no process data yet is `404 process_data_not_found`. Every response is parsed with its own contract
// before it is sent. The inventory cursor is bound to one capture time: a newer inventory makes the next page
// `cursor_expired` (the client restarts from the first page), and a cursor older than 15 minutes is expired too.
import {
  inventoryQuerySchema,
  inventoryViewContract,
  inventoryViewSchema,
  machinePathParamsSchema,
  topProcessesQuerySchema,
  topProcessesViewContract,
  topProcessesViewSchema,
} from '@smd/api-contracts';
import { parseUtcTimestamp } from '@smd/validation';
import {
  decodeInventoryCursor,
  encodeInventoryCursor,
} from '../http/cursor.js';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type {
  ProcessReadRepository,
  RankedProcess,
} from '../repositories/process-reads.js';

const ranked = (list: readonly RankedProcess[]) =>
  list.map((p) => ({
    rank: p.rank,
    pid: p.pid,
    name: p.name,
    cpu_pct: p.cpuPct,
    mem_bytes: p.memBytes,
  }));

export function processViewRoutes(deps: {
  readonly processes: ProcessReadRepository;
  readonly now?: () => Date;
}): RouteDefinition[] {
  const now = deps.now ?? (() => new Date());
  return [
    defineRoute({
      contract: topProcessesViewContract,
      handler: async (req, res) => {
        const { ip } = parseInput(machinePathParamsSchema, req.params);
        const query = parseInput(topProcessesQuerySchema, req.query);
        const at = query.at === undefined ? null : parseUtcTimestamp(query.at);
        const result = await deps.processes.top(ip, at);
        if (result.kind === 'machine_not_found') {
          throw new ApiError('machine_not_found');
        }
        if (result.kind === 'no_data') {
          throw new ApiError('process_data_not_found');
        }
        res.json(
          topProcessesViewSchema.parse({
            machine_ip: result.ip,
            sampled_at: result.sampledAt.toISOString(),
            by_cpu: ranked(result.byCpu),
            by_memory: ranked(result.byMemory),
          }),
        );
      },
    }),

    defineRoute({
      contract: inventoryViewContract,
      handler: async (req, res) => {
        const { ip } = parseInput(machinePathParamsSchema, req.params);
        const query = parseInput(inventoryQuerySchema, req.query);
        const cursor =
          query.cursor === undefined
            ? null
            : decodeInventoryCursor(
                query.cursor,
                { sort: query.sort, order: query.order },
                now(),
              );
        const offset = cursor?.offset ?? 0;
        const result = await deps.processes.inventory(ip, {
          sort: query.sort,
          order: query.order,
          offset,
          limit: query.limit + 1,
        });
        if (result.kind === 'machine_not_found') {
          throw new ApiError('machine_not_found');
        }
        if (result.kind === 'no_data') {
          throw new ApiError('process_data_not_found');
        }
        if (cursor !== null && cursor.capturedKey !== result.capturedKey) {
          throw new ApiError('cursor_expired');
        }
        const page = result.items.slice(0, query.limit);
        res.json(
          inventoryViewSchema.parse({
            machine_ip: result.ip,
            captured_at: result.capturedAt.toISOString(),
            process_count: result.processCount,
            items: page.map((p) => ({
              pid: p.pid,
              name: p.name,
              cpu_pct: p.cpuPct,
              mem_bytes: p.memBytes,
              started_at: p.startedAt?.toISOString() ?? null,
            })),
            next_cursor:
              result.items.length > query.limit
                ? encodeInventoryCursor({
                    sort: query.sort,
                    order: query.order,
                    capturedKey: result.capturedKey,
                    offset: offset + query.limit,
                    issuedAtMs: now().getTime(),
                  })
                : null,
          }),
        );
      },
    }),
  ];
}

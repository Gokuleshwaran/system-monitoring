// D4 `GET /api/v1/machines/{ip}/metrics/history` (E7-10): bounded, downsampled history for charts. A preset `range`
// or an explicit `from` and `to` (validated by the contract: at most 30 days, not older than 30 days), the groups
// to return, read only, viewer and admin. The window decides the source and the bucket size (resolveTimeRange):
// up to 24 hours from the raw samples, longer from the hourly rollups. Empty buckets are omitted so a chart shows
// a gap; nothing is returned as 0 that was not measured. The response is parsed with its own contract.
import {
  machinePathParamsSchema,
  metricsHistoryContract,
  metricsHistoryQuerySchema,
  metricsHistorySchema,
} from '@smd/api-contracts';
import { resolveTimeRange } from '@smd/validation';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type {
  HistoryBucket,
  MetricsHistoryRepository,
} from '../repositories/metrics-history.js';

const statJson = (s: {
  avg: number | null;
  min: number | null;
  max: number | null;
}) => ({
  avg: s.avg,
  min: s.min,
  max: s.max,
});

/** Maps a bucket to the wire shape; a group that was not requested has no field at all. */
export function toPoint(bucket: HistoryBucket) {
  return {
    t: bucket.t.toISOString(),
    ...(bucket.cpu === undefined ? {} : { cpu_pct: statJson(bucket.cpu) }),
    ...(bucket.memory === undefined
      ? {}
      : { mem_used_pct: statJson(bucket.memory) }),
    ...(bucket.gpu === undefined ? {} : { gpu_util_pct: statJson(bucket.gpu) }),
    ...(bucket.diskUsedPctMax === undefined
      ? {}
      : { disk_used_pct_max: bucket.diskUsedPctMax }),
    ...(bucket.diskReadBps === undefined
      ? {}
      : { disk_read_bps: bucket.diskReadBps }),
    ...(bucket.diskWriteBps === undefined
      ? {}
      : { disk_write_bps: bucket.diskWriteBps }),
    ...(bucket.netRxBps === undefined ? {} : { net_rx_bps: bucket.netRxBps }),
    ...(bucket.netTxBps === undefined ? {} : { net_tx_bps: bucket.netTxBps }),
  };
}

export function metricsHistoryRoutes(deps: {
  readonly history: MetricsHistoryRepository;
  readonly now?: () => Date;
}): RouteDefinition[] {
  const now = deps.now ?? (() => new Date());
  return [
    defineRoute({
      contract: metricsHistoryContract,
      handler: async (req, res) => {
        const { ip } = parseInput(machinePathParamsSchema, req.params);
        const query = parseInput(metricsHistoryQuerySchema, req.query);
        const window = resolveTimeRange(
          { range: query.range, from: query.from, to: query.to },
          now(),
        );
        const result = await deps.history.history({
          ip,
          from: window.from,
          to: window.to,
          bucketSeconds: window.bucketSeconds,
          source: window.source,
          groups: query.groups,
        });
        if (result.kind === 'machine_not_found') {
          throw new ApiError('machine_not_found');
        }
        res.json(
          metricsHistorySchema.parse({
            machine_ip: result.ip,
            from: window.from.toISOString(),
            to: window.to.toISOString(),
            bucket_seconds: window.bucketSeconds,
            source: window.source,
            points: result.buckets.map(toPoint),
          }),
        );
      },
    }),
  ];
}

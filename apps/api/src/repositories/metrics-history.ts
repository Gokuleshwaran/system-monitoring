// D4 read side (E7-10): bounded, downsampled history. Windows up to 24 hours are aggregated from the raw samples
// into buckets of 5 s to 5 min; longer windows are read from the hourly rollups (1 h or 2 h buckets, merged with
// weights when a bucket spans more than one hour). Only the tables a requested group needs are read. A bucket with
// no data is never invented: it is simply not returned (a gap), and a metric a machine never reported stays null.
// The bucket size comes from the caller's validated window (always one of a closed list) and travels as a
// parameter, never in the statement text. Bigint columns are cast to float8 (the driver returns bigint as text).
import type { Queryable } from '../db/database.js';

export type MetricGroup = 'cpu' | 'memory' | 'gpu' | 'disk' | 'network';

export interface Stat {
  readonly avg: number | null;
  readonly min: number | null;
  readonly max: number | null;
}

/** One bucket; a field is present only when its group was requested. */
export interface HistoryBucket {
  readonly t: Date;
  readonly cpu?: Stat;
  readonly memory?: Stat;
  readonly gpu?: Stat;
  readonly diskUsedPctMax?: number | null;
  readonly diskReadBps?: number | null;
  readonly diskWriteBps?: number | null;
  readonly netRxBps?: number | null;
  readonly netTxBps?: number | null;
}

export interface HistoryQuery {
  readonly ip: string;
  readonly from: Date;
  readonly to: Date;
  readonly bucketSeconds: number;
  readonly source: 'raw' | 'rollup';
  readonly groups: readonly MetricGroup[];
}

export type HistoryRead =
  | { readonly kind: 'machine_not_found' }
  | {
      readonly kind: 'ok';
      readonly ip: string;
      readonly buckets: readonly HistoryBucket[];
    };

/** One aggregated row of a source query. `t` is the bucket start. */
export interface FastRow {
  t: Date;
  cpu_avg: number | null;
  cpu_min: number | null;
  cpu_max: number | null;
  mem_avg: number | null;
  mem_min: number | null;
  mem_max: number | null;
}
export interface SlowRow {
  t: Date;
  gpu_avg: number | null;
  gpu_min: number | null;
  gpu_max: number | null;
  disk_used_pct_max: number | null;
  disk_read_bps: number | null;
  disk_write_bps: number | null;
  net_rx_bps: number | null;
  net_tx_bps: number | null;
}
/** Rollup rows have the columns of both (the same names, so they merge by the same code). */
export type RollupRow = FastRow & SlowRow;

const stat = (
  avg: number | null,
  min: number | null,
  max: number | null,
): Stat => ({
  avg,
  min,
  max,
});

/**
 * Pure: merges the aggregated rows of the source tables into ascending buckets, keeping only the requested
 * groups. A bucket exists because at least one source row exists for it; a metric missing in it is null.
 */
export function mergeBuckets(
  fast: readonly Partial<FastRow & { t: Date }>[],
  slow: readonly Partial<SlowRow & { t: Date }>[],
  groups: readonly MetricGroup[],
): HistoryBucket[] {
  const want = new Set(groups);
  const byTime = new Map<number, Partial<FastRow & SlowRow> & { t: Date }>();
  for (const row of [...fast, ...slow]) {
    if (row.t === undefined) continue;
    const key = row.t.getTime();
    byTime.set(key, { ...(byTime.get(key) ?? { t: row.t }), ...row });
  }
  return [...byTime.keys()]
    .sort((a, b) => a - b)
    .map((key) => {
      const r = byTime.get(key) as Partial<FastRow & SlowRow> & { t: Date };
      return {
        t: r.t,
        ...(want.has('cpu')
          ? {
              cpu: stat(
                r.cpu_avg ?? null,
                r.cpu_min ?? null,
                r.cpu_max ?? null,
              ),
            }
          : {}),
        ...(want.has('memory')
          ? {
              memory: stat(
                r.mem_avg ?? null,
                r.mem_min ?? null,
                r.mem_max ?? null,
              ),
            }
          : {}),
        ...(want.has('gpu')
          ? {
              gpu: stat(
                r.gpu_avg ?? null,
                r.gpu_min ?? null,
                r.gpu_max ?? null,
              ),
            }
          : {}),
        ...(want.has('disk')
          ? {
              diskUsedPctMax: r.disk_used_pct_max ?? null,
              diskReadBps: r.disk_read_bps ?? null,
              diskWriteBps: r.disk_write_bps ?? null,
            }
          : {}),
        ...(want.has('network')
          ? { netRxBps: r.net_rx_bps ?? null, netTxBps: r.net_tx_bps ?? null }
          : {}),
      };
    })
    .filter(hasData);
}

const statHasData = (s: Stat | undefined): boolean =>
  s !== undefined && (s.avg !== null || s.min !== null || s.max !== null);

/** A bucket with no value at all for the requested groups is no data: it is omitted, never returned as nulls. */
function hasData(bucket: HistoryBucket): boolean {
  return (
    statHasData(bucket.cpu) ||
    statHasData(bucket.memory) ||
    statHasData(bucket.gpu) ||
    [
      bucket.diskUsedPctMax,
      bucket.diskReadBps,
      bucket.diskWriteBps,
      bucket.netRxBps,
      bucket.netTxBps,
    ].some((value) => value !== undefined && value !== null)
  );
}

// ------------------------------------------------------------------------------------------------ SQL
// All statements are constant text. $1 machine, $2 window start, $3 window end, $4 bucket seconds.

const BUCKET = `to_timestamp(floor(extract(epoch from sampled_at) / $4::float8) * $4::float8)`;

const RAW_FAST_SQL = `
select ${BUCKET} as t,
       avg(cpu_pct)::float8 as cpu_avg, min(cpu_pct)::float8 as cpu_min, max(cpu_pct)::float8 as cpu_max,
       avg(mem_used_pct)::float8 as mem_avg, min(mem_used_pct)::float8 as mem_min, max(mem_used_pct)::float8 as mem_max
  from app.metric_samples_fast
 where machine_ip = $1::inet and sampled_at >= $2::timestamptz and sampled_at <= $3::timestamptz
 group by 1
 order by 1`;

const RAW_SLOW_SQL = `
select ${BUCKET} as t,
       avg(gpu_util_pct)::float8 as gpu_avg, min(gpu_util_pct)::float8 as gpu_min, max(gpu_util_pct)::float8 as gpu_max,
       max(disk_used_pct_max)::float8 as disk_used_pct_max,
       avg(disk_read_bps)::float8 as disk_read_bps, avg(disk_write_bps)::float8 as disk_write_bps,
       avg(net_rx_bps)::float8 as net_rx_bps, avg(net_tx_bps)::float8 as net_tx_bps
  from app.metric_samples_slow
 where machine_ip = $1::inet and sampled_at >= $2::timestamptz and sampled_at <= $3::timestamptz
 group by 1
 order by 1`;

/** Weighted mean of the hourly averages by their sample counts; a column with no values stays null. */
const weighted = (column: string): string =>
  `(sum(${column} * sample_count) / nullif(sum(sample_count) filter (where ${column} is not null), 0))::float8`;

const ROLLUP_SQL = `
select to_timestamp(floor(extract(epoch from bucket_start) / $4::float8) * $4::float8) as t,
       ${weighted('cpu_avg')} as cpu_avg, min(cpu_min)::float8 as cpu_min, max(cpu_max)::float8 as cpu_max,
       ${weighted('mem_avg')} as mem_avg, min(mem_min)::float8 as mem_min, max(mem_max)::float8 as mem_max,
       ${weighted('gpu_avg')} as gpu_avg, min(gpu_min)::float8 as gpu_min, max(gpu_max)::float8 as gpu_max,
       max(disk_used_pct_max)::float8 as disk_used_pct_max,
       ${weighted('disk_read_bps_avg')} as disk_read_bps, ${weighted('disk_write_bps_avg')} as disk_write_bps,
       ${weighted('net_rx_bps_avg')} as net_rx_bps, ${weighted('net_tx_bps_avg')} as net_tx_bps
  from app.metric_rollups_hourly
 where machine_ip = $1::inet and bucket_start >= date_trunc('hour', $2::timestamptz) and bucket_start <= $3::timestamptz
 group by 1
 order by 1`;

const needsFast = (groups: readonly MetricGroup[]): boolean =>
  groups.includes('cpu') || groups.includes('memory');
const needsSlow = (groups: readonly MetricGroup[]): boolean =>
  groups.includes('gpu') ||
  groups.includes('disk') ||
  groups.includes('network');

export class MetricsHistoryRepository {
  constructor(private readonly db: Queryable) {}

  async history(query: HistoryQuery): Promise<HistoryRead> {
    const machine = await this.db.query<{ ip: string }>(
      'select host(ip_address) as ip from app.machines where ip_address = $1::inet',
      [query.ip],
    );
    const found = machine[0];
    if (found === undefined) return { kind: 'machine_not_found' };

    const params = [
      query.ip,
      query.from,
      query.to,
      query.bucketSeconds,
    ] as const;
    if (query.source === 'rollup') {
      const rows = await this.db.query<RollupRow>(ROLLUP_SQL, params);
      return {
        kind: 'ok',
        ip: found.ip,
        buckets: mergeBuckets(rows, [], query.groups),
      };
    }
    const fast = needsFast(query.groups)
      ? await this.db.query<FastRow>(RAW_FAST_SQL, params)
      : [];
    const slow = needsSlow(query.groups)
      ? await this.db.query<SlowRow>(RAW_SLOW_SQL, params)
      : [];
    return {
      kind: 'ok',
      ip: found.ip,
      buckets: mergeBuckets(fast, slow, query.groups),
    };
  }
}

// D3 read side (E7-9): the newest values of one machine. Reads the newest fast sample, the newest slow sample and
// the newest per-device rows. Unavailable stays `null` (never 0): a group is `available` only when the machine
// reported at least one value for it. Plain selects only (the API role cannot write). Bigint columns are cast to
// float8 in SQL because the driver returns bigint as text; every value is far below 2^53.
import type { Queryable } from '../db/database.js';

export interface FastSampleRow {
  readonly sampledAt: Date;
  readonly cpuPct: number | null;
  readonly cpuUserPct: number | null;
  readonly cpuSystemPct: number | null;
  readonly loadAvg1: number | null;
  readonly memUsedBytes: number | null;
  readonly memUsedPct: number | null;
  readonly swapUsedBytes: number | null;
}

export interface SlowSampleRow {
  readonly sampledAt: Date;
  readonly gpuUtilPct: number | null;
  readonly gpuMemUsedBytes: number | null;
  readonly gpuTempC: number | null;
  readonly gpuPowerW: number | null;
  readonly diskReadBps: number | null;
  readonly diskWriteBps: number | null;
  readonly diskUsedPctMax: number | null;
  readonly netRxBps: number | null;
  readonly netTxBps: number | null;
}

export interface DeviceRow {
  readonly kind: 'disk' | 'nic' | 'gpu';
  readonly sampledAt: Date;
  readonly device: string;
  readonly usedBytes: number | null;
  readonly totalBytes: number | null;
  readonly readBps: number | null;
  readonly writeBps: number | null;
  readonly rxBps: number | null;
  readonly txBps: number | null;
  readonly utilPct: number | null;
  readonly memUsedBytes: number | null;
  readonly tempC: number | null;
}

export interface LatestSnapshot {
  readonly ip: string;
  readonly ramTotalBytes: number | null;
  readonly gpuStatus: 'supported' | 'unsupported' | 'permission_denied';
  readonly fast: FastSampleRow | null;
  readonly slow: SlowSampleRow | null;
  readonly devices: readonly DeviceRow[];
}

/** The pieces the route turns into the D3 response (all values already follow the "null, never 0" rule). */
export interface LatestMetricsView {
  readonly ip: string;
  readonly cpu: Group<{
    cpuPct: number | null;
    cpuUserPct: number | null;
    cpuSystemPct: number | null;
    loadAvg1: number | null;
  }>;
  readonly memory: Group<{
    usedBytes: number | null;
    totalBytes: number | null;
    usedPct: number | null;
    swapUsedBytes: number | null;
  }>;
  readonly gpu: Group<{
    utilPct: number | null;
    memUsedBytes: number | null;
    tempC: number | null;
    powerW: number | null;
  }>;
  readonly disk: Group<{
    readBps: number | null;
    writeBps: number | null;
    usedPctMax: number | null;
    volumes: readonly {
      device: string;
      usedBytes: number | null;
      totalBytes: number | null;
      readBps: number | null;
      writeBps: number | null;
    }[];
  }>;
  readonly network: Group<{
    rxBps: number | null;
    txBps: number | null;
    interfaces: readonly {
      device: string;
      rxBps: number | null;
      txBps: number | null;
    }[];
  }>;
  readonly gpus: readonly {
    device: string;
    utilPct: number | null;
    memUsedBytes: number | null;
    tempC: number | null;
  }[];
}

export type Group<Values> =
  | ({ readonly available: true; readonly sampledAt: Date } & Values)
  | { readonly available: false };

const anyValue = (values: readonly unknown[]): boolean =>
  values.some((value) => value !== null);

const latest = (...dates: readonly (Date | undefined)[]): Date | undefined =>
  dates.reduce<Date | undefined>(
    (best, date) =>
      date !== undefined && (best === undefined || date > best) ? date : best,
    undefined,
  );

/** Pure: raw rows in, the availability-aware view out. Exported for the unit tests. */
export function buildLatestMetrics(
  snapshot: LatestSnapshot,
): LatestMetricsView {
  const { fast, slow } = snapshot;
  const disks = snapshot.devices.filter((d) => d.kind === 'disk');
  const nics = snapshot.devices.filter((d) => d.kind === 'nic');
  const gpuDevices = snapshot.devices.filter((d) => d.kind === 'gpu');
  const deviceTime = (rows: readonly DeviceRow[]) =>
    latest(...rows.map((r) => r.sampledAt));

  const cpuHas =
    fast !== null &&
    anyValue([fast.cpuPct, fast.cpuUserPct, fast.cpuSystemPct, fast.loadAvg1]);
  const memHas =
    fast !== null &&
    anyValue([fast.memUsedBytes, fast.memUsedPct, fast.swapUsedBytes]);
  const gpuSupported = snapshot.gpuStatus === 'supported';
  const gpuHas =
    gpuSupported &&
    slow !== null &&
    anyValue([
      slow.gpuUtilPct,
      slow.gpuMemUsedBytes,
      slow.gpuTempC,
      slow.gpuPowerW,
    ]);
  const diskHas =
    (slow !== null &&
      anyValue([slow.diskReadBps, slow.diskWriteBps, slow.diskUsedPctMax])) ||
    disks.length > 0;
  const netHas =
    (slow !== null && anyValue([slow.netRxBps, slow.netTxBps])) ||
    nics.length > 0;

  return {
    ip: snapshot.ip,
    cpu:
      cpuHas && fast !== null
        ? {
            available: true,
            sampledAt: fast.sampledAt,
            cpuPct: fast.cpuPct,
            cpuUserPct: fast.cpuUserPct,
            cpuSystemPct: fast.cpuSystemPct,
            loadAvg1: fast.loadAvg1,
          }
        : { available: false },
    memory:
      memHas && fast !== null
        ? {
            available: true,
            sampledAt: fast.sampledAt,
            usedBytes: fast.memUsedBytes,
            totalBytes: snapshot.ramTotalBytes,
            usedPct: fast.memUsedPct,
            swapUsedBytes: fast.swapUsedBytes,
          }
        : { available: false },
    gpu:
      gpuHas && slow !== null
        ? {
            available: true,
            sampledAt: slow.sampledAt,
            utilPct: slow.gpuUtilPct,
            memUsedBytes: slow.gpuMemUsedBytes,
            tempC: slow.gpuTempC,
            powerW: slow.gpuPowerW,
          }
        : { available: false },
    disk: diskHas
      ? {
          available: true,
          sampledAt: latest(slow?.sampledAt, deviceTime(disks)) ?? new Date(0),
          readBps: slow?.diskReadBps ?? null,
          writeBps: slow?.diskWriteBps ?? null,
          usedPctMax: slow?.diskUsedPctMax ?? null,
          volumes: disks.map((d) => ({
            device: d.device,
            usedBytes: d.usedBytes,
            totalBytes: d.totalBytes,
            readBps: d.readBps,
            writeBps: d.writeBps,
          })),
        }
      : { available: false },
    network: netHas
      ? {
          available: true,
          sampledAt: latest(slow?.sampledAt, deviceTime(nics)) ?? new Date(0),
          rxBps: slow?.netRxBps ?? null,
          txBps: slow?.netTxBps ?? null,
          interfaces: nics.map((d) => ({
            device: d.device,
            rxBps: d.rxBps,
            txBps: d.txBps,
          })),
        }
      : { available: false },
    gpus: gpuSupported
      ? gpuDevices.map((d) => ({
          device: d.device,
          utilPct: d.utilPct,
          memUsedBytes: d.memUsedBytes,
          tempC: d.tempC,
        }))
      : [],
  };
}

interface MachineRaw {
  ip: string;
  ram_total_bytes: number | null;
  gpu_status: LatestSnapshot['gpuStatus'] | null;
}
interface FastRaw {
  sampled_at: Date;
  cpu_pct: number | null;
  cpu_user_pct: number | null;
  cpu_system_pct: number | null;
  load_avg_1: number | null;
  mem_used_bytes: number | null;
  mem_used_pct: number | null;
  swap_used_bytes: number | null;
}
interface SlowRaw {
  sampled_at: Date;
  gpu_util_pct: number | null;
  gpu_mem_used_bytes: number | null;
  gpu_temp_c: number | null;
  gpu_power_w: number | null;
  disk_read_bps: number | null;
  disk_write_bps: number | null;
  disk_used_pct_max: number | null;
  net_rx_bps: number | null;
  net_tx_bps: number | null;
}
interface DeviceRaw {
  kind: DeviceRow['kind'];
  sampled_at: Date;
  device: string;
  used_bytes: number | null;
  total_bytes: number | null;
  read_bps: number | null;
  write_bps: number | null;
  rx_bps: number | null;
  tx_bps: number | null;
  util_pct: number | null;
  mem_used_bytes: number | null;
  temp_c: number | null;
}

export class LatestMetricsRepository {
  constructor(private readonly db: Queryable) {}

  /** The newest values of the machine with this canonical IP, or null when there is no such machine. */
  async latest(ip: string): Promise<LatestMetricsView | null> {
    const machine = await this.db.query<MachineRaw>(
      `select host(m.ip_address) as ip, m.ram_total_bytes::float8 as ram_total_bytes, c.gpu_status
         from app.machines m
         left join app.machine_capabilities c on c.machine_ip = m.ip_address
        where m.ip_address = $1::inet`,
      [ip],
    );
    const row = machine[0];
    if (row === undefined) return null;

    const fast = await this.db.query<FastRaw>(
      `select sampled_at, cpu_pct, cpu_user_pct, cpu_system_pct, load_avg_1,
              mem_used_bytes::float8 as mem_used_bytes, mem_used_pct, swap_used_bytes::float8 as swap_used_bytes
         from app.metric_samples_fast
        where machine_ip = $1::inet
        order by sampled_at desc limit 1`,
      [ip],
    );
    const slow = await this.db.query<SlowRaw>(
      `select sampled_at, gpu_util_pct, gpu_mem_used_bytes::float8 as gpu_mem_used_bytes, gpu_temp_c, gpu_power_w,
              disk_read_bps::float8 as disk_read_bps, disk_write_bps::float8 as disk_write_bps, disk_used_pct_max,
              net_rx_bps::float8 as net_rx_bps, net_tx_bps::float8 as net_tx_bps
         from app.metric_samples_slow
        where machine_ip = $1::inet
        order by sampled_at desc limit 1`,
      [ip],
    );
    // Per kind, only the newest sampling instant (device detail is sampled every 30 s, apart from the totals).
    const devices = await this.db.query<DeviceRaw>(
      `select d.kind, d.sampled_at, d.device,
              d.used_bytes::float8 as used_bytes, d.total_bytes::float8 as total_bytes,
              d.read_bps::float8 as read_bps, d.write_bps::float8 as write_bps,
              d.rx_bps::float8 as rx_bps, d.tx_bps::float8 as tx_bps,
              d.util_pct, d.mem_used_bytes::float8 as mem_used_bytes, d.temp_c
         from (select k.kind
                 from (values ('disk'), ('nic'), ('gpu')) as k(kind)) kinds
         cross join lateral (
           select max(x.sampled_at) as at
             from app.metric_device_samples x
            where x.machine_ip = $1::inet and x.kind = kinds.kind) newest
         join app.metric_device_samples d
           on d.machine_ip = $1::inet and d.kind = kinds.kind and d.sampled_at = newest.at
        order by d.kind, d.device`,
      [ip],
    );

    const f = fast[0];
    const s = slow[0];
    return buildLatestMetrics({
      ip: row.ip,
      ramTotalBytes: row.ram_total_bytes,
      gpuStatus: row.gpu_status ?? 'unsupported',
      fast:
        f === undefined
          ? null
          : {
              sampledAt: f.sampled_at,
              cpuPct: f.cpu_pct,
              cpuUserPct: f.cpu_user_pct,
              cpuSystemPct: f.cpu_system_pct,
              loadAvg1: f.load_avg_1,
              memUsedBytes: f.mem_used_bytes,
              memUsedPct: f.mem_used_pct,
              swapUsedBytes: f.swap_used_bytes,
            },
      slow:
        s === undefined
          ? null
          : {
              sampledAt: s.sampled_at,
              gpuUtilPct: s.gpu_util_pct,
              gpuMemUsedBytes: s.gpu_mem_used_bytes,
              gpuTempC: s.gpu_temp_c,
              gpuPowerW: s.gpu_power_w,
              diskReadBps: s.disk_read_bps,
              diskWriteBps: s.disk_write_bps,
              diskUsedPctMax: s.disk_used_pct_max,
              netRxBps: s.net_rx_bps,
              netTxBps: s.net_tx_bps,
            },
      devices: devices.map((d) => ({
        kind: d.kind,
        sampledAt: d.sampled_at,
        device: d.device,
        usedBytes: d.used_bytes,
        totalBytes: d.total_bytes,
        readBps: d.read_bps,
        writeBps: d.write_bps,
        rxBps: d.rx_bps,
        txBps: d.tx_bps,
        utilPct: d.util_pct,
        memUsedBytes: d.mem_used_bytes,
        tempC: d.temp_c,
      })),
    });
  }
}

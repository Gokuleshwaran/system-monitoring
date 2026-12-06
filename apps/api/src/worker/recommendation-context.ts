// Gathers what a recommendation needs (E9-11) for the alerts a cycle is about to open or escalate: the nearest
// top-process snapshot, the volume, memory or GPU detail, or the last contact. One query per source for all targets,
// read-only, parameterized. Anything missing stays missing: the template says "not available".
import type { Queryable } from '../db/database.js';
import type { Action, Evidence } from './lifecycle.js';
import {
  estimateTimeToFull,
  renderRecommendation,
  type ProcessRow,
  type ProcessSnapshot,
  type RecContext,
} from './recommendations.js';

type Target =
  | Extract<Action, { kind: 'open' }>
  | Extract<Action, { kind: 'escalate' | 'deescalate' }>;

function isTarget(action: Action): action is Target {
  return action.kind === 'open' || action.kind === 'escalate';
}

function target(action: Target): {
  ip: string;
  ruleKey: string;
  subject: string;
  severity: 'warning' | 'critical';
  evidence: Evidence;
} {
  return action.kind === 'open'
    ? {
        ip: action.machine_ip,
        ruleKey: action.rule_key,
        subject: action.subject,
        severity: action.severity,
        evidence: action.evidence,
      }
    : {
        ip: action.machine_ip,
        ruleKey: action.rule_key,
        subject: action.subject,
        severity: action.to_severity,
        evidence: action.evidence,
      };
}

interface ProcRow {
  ip: string;
  at_ms: string;
  name: string;
  cpu_pct: number | null;
  mem_bytes: number | null;
  cpu_rank: number | null;
  mem_rank: number | null;
}

async function readProcesses(
  db: Queryable,
  ips: readonly string[],
): Promise<Map<string, ProcessSnapshot>> {
  const out = new Map<string, ProcessSnapshot>();
  if (ips.length === 0) return out;
  const rows = await db.query<ProcRow>(
    `select host(machine_ip) as ip, (extract(epoch from sampled_at) * 1000)::bigint::text as at_ms,
            name, cpu_pct::float8 as cpu_pct, mem_bytes::float8 as mem_bytes,
            cpu_rank::int as cpu_rank, mem_rank::int as mem_rank
       from app.process_top_snapshots
      where machine_ip = any($1::inet[]) and sampled_at >= now() - interval '60 seconds'`,
    [[...ips]],
  );
  // The latest snapshot of each machine inside the 60 seconds.
  const latest = new Map<string, number>();
  for (const row of rows) {
    latest.set(row.ip, Math.max(latest.get(row.ip) ?? 0, Number(row.at_ms)));
  }
  for (const [ip, at] of latest) {
    const mine = rows.filter((r) => r.ip === ip && Number(r.at_ms) === at);
    const toRow = (r: ProcRow): ProcessRow => ({
      name: r.name,
      cpuPct: r.cpu_pct,
      memBytes: r.mem_bytes,
    });
    out.set(ip, {
      sampledAtMs: at,
      byCpu: mine
        .filter((r) => r.cpu_rank !== null)
        .sort((a, b) => (a.cpu_rank ?? 0) - (b.cpu_rank ?? 0))
        .map(toRow),
      byMem: mine
        .filter((r) => r.mem_rank !== null)
        .sort((a, b) => (a.mem_rank ?? 0) - (b.mem_rank ?? 0))
        .map(toRow),
    });
  }
  return out;
}

interface DiskRow {
  ip: string;
  device: string;
  used: number | null;
  total: number | null;
  slope: number | null;
  oldest_age_s: number | null;
}

async function readDisks(
  db: Queryable,
  ips: readonly string[],
  devices: readonly string[],
): Promise<Map<string, DiskRow>> {
  const out = new Map<string, DiskRow>();
  if (ips.length === 0) return out;
  const rows = await db.query<DiskRow>(
    `select host(machine_ip) as ip, device,
            (array_agg(used_bytes order by sampled_at desc))[1]::float8 as used,
            (array_agg(total_bytes order by sampled_at desc))[1]::float8 as total,
            regr_slope(used_bytes::float8, extract(epoch from sampled_at))
              filter (where sampled_at >= now() - interval '24 hours') as slope,
            extract(epoch from (now() - min(sampled_at)))::float8 as oldest_age_s
       from app.metric_device_samples
      where machine_ip = any($1::inet[]) and kind = 'disk' and device = any($2::text[])
        and sampled_at >= now() - interval '48 hours' and used_bytes is not null
      group by machine_ip, device`,
    [[...ips], [...devices]],
  );
  for (const row of rows) out.set(`${row.ip}|${row.device}`, row);
  return out;
}

async function readRam(
  db: Queryable,
  ips: readonly string[],
): Promise<
  Map<
    string,
    { used: number | null; swap: number | null; total: number | null }
  >
> {
  const out = new Map<
    string,
    { used: number | null; swap: number | null; total: number | null }
  >();
  if (ips.length === 0) return out;
  const samples = await db.query<{
    ip: string;
    used: number | null;
    swap: number | null;
  }>(
    `select distinct on (machine_ip) host(machine_ip) as ip, mem_used_bytes::float8 as used,
            swap_used_bytes::float8 as swap
       from app.metric_samples_fast
      where machine_ip = any($1::inet[]) and sampled_at >= now() - interval '60 seconds'
      order by machine_ip, sampled_at desc`,
    [[...ips]],
  );
  const totals = await db.query<{ ip: string; total: number | null }>(
    `select host(ip_address) as ip, ram_total_bytes::float8 as total
       from app.machines where ip_address = any($1::inet[])`,
    [[...ips]],
  );
  const total = new Map(totals.map((t) => [t.ip, t.total]));
  for (const s of samples) {
    out.set(s.ip, {
      used: s.used,
      swap: s.swap,
      total: total.get(s.ip) ?? null,
    });
  }
  for (const [ip, t] of total) {
    if (!out.has(ip)) out.set(ip, { used: null, swap: null, total: t });
  }
  return out;
}

async function readGpus(
  db: Queryable,
  ips: readonly string[],
): Promise<
  Map<string, { util: number | null; mem: number | null; temp: number | null }>
> {
  const out = new Map<
    string,
    { util: number | null; mem: number | null; temp: number | null }
  >();
  if (ips.length === 0) return out;
  const rows = await db.query<{
    ip: string;
    device: string;
    util: number | null;
    mem: number | null;
    temp: number | null;
  }>(
    `select distinct on (machine_ip, device) host(machine_ip) as ip, device, util_pct::float8 as util,
            mem_used_bytes::float8 as mem, temp_c::float8 as temp
       from app.metric_device_samples
      where machine_ip = any($1::inet[]) and kind = 'gpu' and sampled_at >= now() - interval '2 minutes'
      order by machine_ip, device, sampled_at desc`,
    [[...ips]],
  );
  for (const r of rows) out.set(`${r.ip}|${r.device}`, r);
  return out;
}

async function readOffline(
  db: Queryable,
  ips: readonly string[],
): Promise<
  Map<
    string,
    {
      heartbeatMs: number | null;
      depth: number | null;
      oldestMs: number | null;
    }
  >
> {
  const out = new Map<
    string,
    {
      heartbeatMs: number | null;
      depth: number | null;
      oldestMs: number | null;
    }
  >();
  if (ips.length === 0) return out;
  const rows = await db.query<{
    ip: string;
    heartbeat_ms: number | null;
    depth: number | null;
    oldest_ms: number | null;
  }>(
    `select host(m.ip_address) as ip,
            (extract(epoch from m.last_heartbeat_at) * 1000)::float8 as heartbeat_ms,
            a.last_queue_depth::int as depth,
            (extract(epoch from a.last_queue_oldest_at) * 1000)::float8 as oldest_ms
       from app.machines m
       left join app.agent_ip_history h on h.machine_ip = m.ip_address and h.ended_at is null
       left join app.agents a on a.agent_id = h.agent_id
      where m.ip_address = any($1::inet[])`,
    [[...ips]],
  );
  for (const r of rows) {
    out.set(r.ip, {
      heartbeatMs: r.heartbeat_ms,
      depth: r.depth,
      oldestMs: r.oldest_ms,
    });
  }
  return out;
}

/**
 * Returns the actions with a `recommendation` attached to every `open` and `escalate` that has a template. Reads
 * only. A rule without a template, or any gap in the data, yields advice that says what was not available.
 */
export async function attachRecommendations(
  db: Queryable,
  actions: readonly Action[],
): Promise<Action[]> {
  const targets = actions.filter(isTarget);
  if (targets.length === 0) return [...actions];
  const info = targets.map(target);
  const ipsFor = (rules: readonly string[]): string[] => [
    ...new Set(info.filter((t) => rules.includes(t.ruleKey)).map((t) => t.ip)),
  ];

  const [processes, disks, ram, gpus, offline] = await Promise.all([
    readProcesses(db, ipsFor(['cpu_high', 'ram_high'])),
    readDisks(
      db,
      ipsFor(['disk_high']),
      info.filter((t) => t.ruleKey === 'disk_high').map((t) => t.subject),
    ),
    readRam(db, ipsFor(['ram_high'])),
    readGpus(db, ipsFor(['gpu_high'])),
    readOffline(db, ipsFor(['offline'])),
  ]);

  return actions.map((action) => {
    if (!isTarget(action)) return action;
    const t = target(action);
    const ctx: RecContext = {
      machineIp: t.ip,
      ruleKey: t.ruleKey,
      severity: t.severity,
      subject: t.subject,
      alertEvidence: t.evidence,
      processes: processes.get(t.ip) ?? null,
      ...(t.ruleKey === 'disk_high'
        ? diskContext(disks.get(`${t.ip}|${t.subject}`))
        : {}),
      ...(t.ruleKey === 'ram_high' ? ramContext(ram.get(t.ip)) : {}),
      ...(t.ruleKey === 'gpu_high'
        ? gpuContext(gpus.get(`${t.ip}|${t.subject}`))
        : {}),
      ...(t.ruleKey === 'offline' ? offlineContext(offline.get(t.ip)) : {}),
    };
    const recommendation = renderRecommendation(ctx);
    return recommendation === null ? action : { ...action, recommendation };
  });
}

function diskContext(row: DiskRow | undefined): Pick<RecContext, 'disk'> {
  if (row === undefined || row.used === null || row.total === null) return {};
  return {
    disk: {
      usedBytes: row.used,
      totalBytes: row.total,
      timeToFull: estimateTimeToFull({
        slopeBytesPerSecond: row.slope,
        freeBytes: row.total - row.used,
        oldestSampleAgeSeconds: row.oldest_age_s,
      }),
    },
  };
}

function ramContext(
  row:
    | { used: number | null; swap: number | null; total: number | null }
    | undefined,
): Pick<RecContext, 'ram'> {
  return row === undefined
    ? {}
    : {
        ram: {
          usedBytes: row.used,
          totalBytes: row.total,
          swapUsedBytes: row.swap,
        },
      };
}

function gpuContext(
  row:
    | { util: number | null; mem: number | null; temp: number | null }
    | undefined,
): Pick<RecContext, 'gpu'> {
  return row === undefined
    ? {}
    : { gpu: { utilPct: row.util, memUsedBytes: row.mem, tempC: row.temp } };
}

function offlineContext(
  row:
    | {
        heartbeatMs: number | null;
        depth: number | null;
        oldestMs: number | null;
      }
    | undefined,
): Pick<RecContext, 'offline'> {
  return row === undefined
    ? {}
    : {
        offline: {
          lastHeartbeatAtMs: row.heartbeatMs,
          queueDepth: row.depth,
          queueOldestAtMs: row.oldestMs,
        },
      };
}

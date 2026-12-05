// The machine registry, read side (E7-3, E7-5). The IP is the key; no UUID machine key exists. `host()` returns the
// address without the mask, so the value is the canonical text the rest of the system uses. Status is derived by
// the view `app.machine_status` (45 s offline, 24 h stale); `agent_state` and the replacement pointer are derived
// here from `agent_ip_history`, and no agent id ever leaves this module.
import type { MachineCursor } from '../http/cursor.js';
import type { Queryable } from '../db/database.js';

export interface MachineRow {
  readonly ip: string;
  readonly hostname: string | null;
  readonly osFamily: 'windows' | 'linux';
  readonly lastHeartbeatAt: Date | null;
  readonly status: 'online' | 'offline' | 'stale';
}

interface Raw {
  ip: string;
  hostname: string | null;
  os_family: 'windows' | 'linux';
  last_heartbeat_at: Date | null;
  status: 'online' | 'offline' | 'stale';
}

export type AgentState = 'active' | 'moved' | 'revoked' | 'none';

export interface MachineListEntry {
  readonly ip: string;
  readonly hostname: string | null;
  readonly osFamily: 'windows' | 'linux';
  readonly status: 'online' | 'offline' | 'stale';
  readonly firstSeenAt: Date;
  readonly lastHeartbeatAt: Date | null;
  readonly lastSampleAt: Date | null;
  readonly cpuPct: number | null;
  readonly memUsedPct: number | null;
  readonly diskUsedPctMax: number | null;
  readonly gpuUtilPct: number | null;
  readonly openAlerts: number;
  readonly agentState: AgentState;
  /** The sort value of this row as the cursor needs it (null sorts last). */
  readonly cursorValue: string | null;
}

export interface MachineIpAssociation {
  readonly assignedAt: Date;
  readonly endedAt: Date | null;
  readonly reason: 'enrollment' | 'ip_change' | 'reinstall' | 'manual';
  readonly previousIp: string | null;
}

export interface MachineDetailEntry extends MachineListEntry {
  readonly osVersion: string | null;
  readonly arch: string | null;
  readonly cpuModel: string | null;
  readonly cpuLogicalCores: number | null;
  readonly ramTotalBytes: number | null;
  readonly isVm: boolean | null;
  readonly capabilities: {
    readonly gpuStatus: 'supported' | 'unsupported' | 'permission_denied';
    readonly gpuVendor: string | null;
    readonly gpuCount: number | null;
    readonly gpuDriverVersion: string | null;
    readonly hasLoadAverage: boolean;
    readonly detectedAt: Date | null;
  };
  readonly replacedByIp: string | null;
  readonly ipHistory: readonly MachineIpAssociation[];
}

export interface MachineListQuery {
  readonly status: 'online' | 'offline' | 'stale' | null;
  readonly osFamily: 'windows' | 'linux' | null;
  /** IP prefix or hostname substring, as typed by the caller (wildcards are escaped here). */
  readonly q: string | null;
  readonly sort: MachineCursor['sort'];
  readonly order: 'asc' | 'desc';
  readonly after: MachineCursor | null;
  /** The number of rows to read (the caller asks for one more than the page to learn whether there is a next). */
  readonly limit: number;
}

interface ItemRaw {
  ip: string;
  hostname: string | null;
  os_family: 'windows' | 'linux';
  status: 'online' | 'offline' | 'stale';
  first_seen_at: Date;
  last_heartbeat_at: Date | null;
  last_sample_at: Date | null;
  cpu_pct: number | null;
  mem_used_pct: number | null;
  disk_used_pct_max: number | null;
  gpu_util_pct: number | null;
  open_alerts: number;
  agent_state: AgentState;
  cursor_value: string | null;
}

/** Escapes `\`, `%` and `_` so that caller text is matched literally by LIKE (with `escape '\'`). */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// ------------------------------------------------------------------------------------------------ SQL fragments
// All text below is constant; only values travel as parameters. The three sort variants differ in the ordering
// expression, which is chosen from this closed table, never built from input.

const EXTRA_PARAMS_UNUSED = '($5::text is null or $5::text is not null)';

interface SortVariant {
  /** The ordering expression in terms of the page alias `p`. */
  readonly orderBy: (dir: 'asc' | 'desc') => string;
  /** The keyset condition in terms of the table alias `m`; `op` is `>` or `<`. */
  readonly keyset: (op: '>' | '<') => string;
  readonly cursorValue: string;
}

function valueKeyset(column: string, cast: string) {
  return (op: '>' | '<') => `(
    $6::inet is null
    or ($5::${cast} is not null and (
         ${column} ${op} $5::${cast}
         or (${column} = $5::${cast} and m.ip_address ${op} $6::inet)
         or ${column} is null))
    or ($5::${cast} is null and ${column} is null and m.ip_address ${op} $6::inet))`;
}

const SORTS: Record<MachineCursor['sort'], SortVariant> = {
  ip: {
    orderBy: (dir) => `p.ip_address ${dir}`,
    keyset: (op) =>
      `($6::inet is null or m.ip_address ${op} $6::inet) and ${EXTRA_PARAMS_UNUSED}`,
    cursorValue: `host(m.ip_address)`,
  },
  hostname: {
    orderBy: (dir) =>
      `p.hostname collate "C" ${dir} nulls last, p.ip_address ${dir}`,
    keyset: valueKeyset('(m.hostname collate "C")', 'text'),
    cursorValue: `m.hostname`,
  },
  last_heartbeat_at: {
    orderBy: (dir) =>
      `p.last_heartbeat_at ${dir} nulls last, p.ip_address ${dir}`,
    keyset: valueKeyset('m.last_heartbeat_at', 'timestamptz'),
    cursorValue: `to_char(m.last_heartbeat_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  },
};

/** The agent that most recently held this IP, and what became of it. */
const AGENT_STATE_SQL = `
  coalesce(
    case
      when exists (
        select 1
          from app.agent_ip_history h
          join app.agents a on a.agent_id = h.agent_id
         where h.machine_ip = p.ip_address and h.ended_at is null and a.status = 'active')
        then 'active'
      else (
        select case
                 when a.status = 'revoked' then 'revoked'
                 when exists (select 1 from app.agent_ip_history o
                               where o.agent_id = a.agent_id and o.ended_at is null) then 'moved'
                 else 'none'
               end
          from app.agent_ip_history h
          join app.agents a on a.agent_id = h.agent_id
         where h.machine_ip = p.ip_address
         order by h.assigned_at desc, h.id desc
         limit 1)
    end,
    'none')`;

function itemsSql(
  keyset: string,
  orderBy: string,
  cursorValue: string,
): string {
  return `
with page as (
  select m.ip_address, host(m.ip_address) as ip, m.hostname, m.os_family, m.first_seen_at,
         m.last_heartbeat_at, s.status, ${cursorValue} as cursor_value
    from app.machines m
    join app.machine_status s on s.ip_address = m.ip_address
   where ($1::text is null or s.status = $1::text)
     and ($2::text is null or m.os_family = $2::text)
     and ($3::text is null
          or host(m.ip_address) like $3::text escape '\\'
          or m.hostname ilike $4::text escape '\\')
     and ($7::inet is null or m.ip_address = $7::inet)
     and ${keyset}
   order by ${orderBy.replace(/\bp\./g, 'm.')}
   limit $8::int
)
select p.ip, p.hostname, p.os_family, p.status, p.first_seen_at, p.last_heartbeat_at, p.cursor_value,
       f.sampled_at as last_sample_at, f.cpu_pct, f.mem_used_pct,
       d.disk_used_pct_max, g.gpu_util_pct, coalesce(al.open_alerts, 0) as open_alerts,
       ${AGENT_STATE_SQL} as agent_state
  from page p
  left join lateral (
    select sampled_at, cpu_pct, mem_used_pct
      from app.metric_samples_fast
     where machine_ip = p.ip_address
     order by sampled_at desc limit 1) f on true
  left join lateral (
    select gpu_util_pct
      from app.metric_samples_slow
     where machine_ip = p.ip_address
     order by sampled_at desc limit 1) g on true
  left join lateral (
    select max(100.0 * x.used_bytes / nullif(x.total_bytes, 0))::float8 as disk_used_pct_max
      from app.metric_device_samples x
     where x.machine_ip = p.ip_address and x.kind = 'disk'
       and x.sampled_at = (select max(y.sampled_at) from app.metric_device_samples y
                            where y.machine_ip = p.ip_address and y.kind = 'disk')) d on true
  left join lateral (
    select count(*)::int as open_alerts
      from app.alerts
     where machine_ip = p.ip_address and status = 'open') al on true
 order by ${orderBy}`;
}

function toEntry(row: ItemRaw): MachineListEntry {
  return {
    ip: row.ip,
    hostname: row.hostname,
    osFamily: row.os_family,
    status: row.status,
    firstSeenAt: row.first_seen_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    lastSampleAt: row.last_sample_at,
    cpuPct: row.cpu_pct,
    memUsedPct: row.mem_used_pct,
    diskUsedPctMax: row.disk_used_pct_max,
    gpuUtilPct: row.gpu_util_pct,
    openAlerts: row.open_alerts,
    agentState: row.agent_state,
    cursorValue: row.cursor_value,
  };
}

interface DetailRaw {
  os_version: string | null;
  arch: string | null;
  cpu_model: string | null;
  cpu_logical_cores: number | null;
  ram_total_bytes: string | null;
  is_vm: boolean | null;
  gpu_status: 'supported' | 'unsupported' | 'permission_denied' | null;
  gpu_vendor: string | null;
  gpu_count: number | null;
  gpu_driver_version: string | null;
  has_load_average: boolean | null;
  detected_at: Date | null;
  replaced_by_ip: string | null;
}

interface HistoryRaw {
  assigned_at: Date;
  ended_at: Date | null;
  reason: MachineIpAssociation['reason'];
  previous_ip: string | null;
}

export const IP_HISTORY_LIMIT = 20;

export class MachineRepository {
  constructor(private readonly db: Queryable) {}

  /** The machine with this canonical IP, or null. */
  async findByIp(ip: string): Promise<MachineRow | null> {
    const rows = await this.db.query<Raw>(
      `select host(m.ip_address) as ip, m.hostname, m.os_family, m.last_heartbeat_at, s.status
         from app.machines m
         join app.machine_status s on s.ip_address = m.ip_address
        where m.ip_address = $1::inet`,
      [ip],
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          ip: row.ip,
          hostname: row.hostname,
          osFamily: row.os_family,
          lastHeartbeatAt: row.last_heartbeat_at,
          status: row.status,
        };
  }

  /** One page of machines, `limit` rows at most, in the requested order (D1). Nulls sort last in both orders. */
  async list(query: MachineListQuery): Promise<MachineListEntry[]> {
    const variant = SORTS[query.sort];
    const op = query.order === 'asc' ? '>' : '<';
    const text = itemsSql(
      variant.keyset(op),
      variant.orderBy(query.order),
      variant.cursorValue,
    );
    const q = query.q;
    const rows = await this.db.query<ItemRaw>(text, [
      query.status,
      query.osFamily,
      q === null ? null : `${escapeLike(q)}%`,
      q === null ? null : `%${escapeLike(q)}%`,
      query.after?.value ?? null,
      query.after?.ip ?? null,
      null,
      query.limit,
    ]);
    return rows.map(toEntry);
  }

  /** One machine with its capabilities, agent state, replacement pointer and association history (D2). */
  async detail(ip: string): Promise<MachineDetailEntry | null> {
    const variant = SORTS.ip;
    const items = await this.db.query<ItemRaw>(
      itemsSql(
        variant.keyset('>'),
        variant.orderBy('asc'),
        variant.cursorValue,
      ),
      [null, null, null, null, null, null, ip, 1],
    );
    const item = items[0];
    if (item === undefined) return null;

    const extra = await this.db.query<DetailRaw>(
      `select m.os_version, m.arch, m.cpu_model, m.cpu_logical_cores, m.ram_total_bytes::text as ram_total_bytes,
              m.is_vm, c.gpu_status, c.gpu_vendor, c.gpu_count, c.gpu_driver_version, c.has_load_average,
              c.detected_at,
              (select host(o.machine_ip)
                 from (select h.agent_id from app.agent_ip_history h
                        where h.machine_ip = m.ip_address
                        order by h.assigned_at desc, h.id desc limit 1) last
                 join app.agent_ip_history o on o.agent_id = last.agent_id and o.ended_at is null
                where o.machine_ip <> m.ip_address) as replaced_by_ip
         from app.machines m
         left join app.machine_capabilities c on c.machine_ip = m.ip_address
        where m.ip_address = $1::inet`,
      [ip],
    );
    const detail = extra[0];
    if (detail === undefined) return null;

    const history = await this.db.query<HistoryRaw>(
      `select h.assigned_at, h.ended_at, h.reason,
              (select host(prev.machine_ip)
                 from app.agent_ip_history prev
                where prev.agent_id = h.agent_id and prev.id < h.id
                order by prev.id desc limit 1) as previous_ip
         from app.agent_ip_history h
        where h.machine_ip = $1::inet
        order by h.assigned_at desc, h.id desc
        limit $2::int`,
      [ip, IP_HISTORY_LIMIT],
    );

    return {
      ...toEntry(item),
      osVersion: detail.os_version,
      arch: detail.arch,
      cpuModel: detail.cpu_model,
      cpuLogicalCores: detail.cpu_logical_cores,
      ramTotalBytes:
        detail.ram_total_bytes === null ? null : Number(detail.ram_total_bytes),
      isVm: detail.is_vm,
      capabilities: {
        gpuStatus: detail.gpu_status ?? 'unsupported',
        gpuVendor: detail.gpu_vendor,
        gpuCount: detail.gpu_count,
        gpuDriverVersion: detail.gpu_driver_version,
        hasLoadAverage: detail.has_load_average ?? false,
        detectedAt: detail.detected_at,
      },
      replacedByIp: item.agent_state === 'moved' ? detail.replaced_by_ip : null,
      ipHistory: history.map((h) => ({
        assignedAt: h.assigned_at,
        endedAt: h.ended_at,
        reason: h.reason,
        previousIp: h.previous_ip,
      })),
    };
  }
}

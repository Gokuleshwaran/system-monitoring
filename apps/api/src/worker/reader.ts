// What a cycle reads (E9-4): the enabled rules, the machines that have an active agent, and the samples of the
// evaluated range, as the least-privilege role `smd_worker`. One query per source for all machines, never one per
// machine. Every statement is a constant; values travel as parameters.
import type { Queryable } from '../db/database.js';
import type { MachineInput, MachineSamples, Rule } from './evaluate.js';
import type { AlertState } from './lifecycle.js';
import type { Sample } from './series.js';

interface RuleRow {
  rule_key: string;
  metric: string;
  subject_kind: 'machine' | 'volume' | 'gpu';
  warning_threshold: number | null;
  critical_threshold: number | null;
  window_seconds: number;
  clear_points: number;
  cooldown_seconds: number;
  version: number;
}

export async function readRules(db: Queryable): Promise<Rule[]> {
  const rows = await db.query<RuleRow>(
    `select rule_key, metric, subject_kind, warning_threshold, critical_threshold,
            window_seconds, clear_points::int as clear_points, cooldown_seconds, version
       from app.alert_rules
      where enabled
      order by rule_key`,
  );
  return rows.map((row) => ({
    ruleKey: row.rule_key,
    metric: row.metric,
    subjectKind: row.subject_kind,
    warning: row.warning_threshold,
    critical: row.critical_threshold,
    windowSeconds: row.window_seconds,
    clearPoints: row.clear_points,
    cooldownSeconds: row.cooldown_seconds,
    version: row.version,
  }));
}

interface MachineRow {
  ip: string;
  age_s: number | null;
  db_now_ms: string;
}

/** Machines whose current agent is active. The database clock is the only clock (`now()`). */
export async function readMachines(
  db: Queryable,
): Promise<{ dbNowMs: number; machines: Omit<MachineInput, 'samples'>[] }> {
  const rows = await db.query<MachineRow>(
    `select host(m.ip_address) as ip,
            extract(epoch from (now() - m.last_heartbeat_at))::float8 as age_s,
            (extract(epoch from now()) * 1000)::bigint::text as db_now_ms
       from app.machines m
       join app.agent_ip_history h on h.machine_ip = m.ip_address and h.ended_at is null
       join app.agents a on a.agent_id = h.agent_id and a.status = 'active'
      order by m.ip_address`,
  );
  const first = rows[0];
  const dbNowMs =
    first === undefined
      ? Number((await readDbNow(db)) ?? Date.now())
      : Number(first.db_now_ms);
  return {
    dbNowMs,
    machines: rows.map((row) => ({
      ip: row.ip,
      heartbeatAgeSeconds: row.age_s,
    })),
  };
}

async function readDbNow(db: Queryable): Promise<number | null> {
  const rows = await db.query<{ ms: string }>(
    `select (extract(epoch from now()) * 1000)::bigint::text as ms`,
  );
  return rows[0] === undefined ? null : Number(rows[0].ms);
}

interface SampleRow {
  ip: string;
  at_ms: string;
  metric: string;
  subject: string;
  value: number;
}

/**
 * The samples of `[fromMs, toMs)` for the given machines, as (machine, metric, subject) series. The range reaches
 * back by the carry limit of the slower sources, so a bucket can still find its latest sample.
 */
export async function readSamples(
  db: Queryable,
  ips: readonly string[],
  fromMs: number,
  toMs: number,
): Promise<Map<string, MachineSamples>> {
  const result = new Map<string, Map<string, Map<string, Sample[]>>>();
  if (ips.length === 0) return result;
  const rows = await db.query<SampleRow>(
    `select host(machine_ip) as ip, (extract(epoch from sampled_at) * 1000)::bigint::text as at_ms,
            'cpu_pct' as metric, '' as subject, cpu_pct::float8 as value
       from app.metric_samples_fast
      where machine_ip = any($1::inet[]) and sampled_at >= $2 and sampled_at < $3 and cpu_pct is not null
     union all
     select host(machine_ip), (extract(epoch from sampled_at) * 1000)::bigint::text,
            'mem_used_pct', '', mem_used_pct::float8
       from app.metric_samples_fast
      where machine_ip = any($1::inet[]) and sampled_at >= $2 and sampled_at < $3 and mem_used_pct is not null
     union all
     select host(machine_ip), (extract(epoch from sampled_at) * 1000)::bigint::text,
            'disk_used_pct', device, (used_bytes::float8 / total_bytes::float8 * 100)
       from app.metric_device_samples
      where machine_ip = any($1::inet[]) and sampled_at >= $2 and sampled_at < $3
        and kind = 'disk' and used_bytes is not null and total_bytes > 0
     union all
     select host(machine_ip), (extract(epoch from sampled_at) * 1000)::bigint::text,
            'gpu_util_pct', device, util_pct::float8
       from app.metric_device_samples
      where machine_ip = any($1::inet[]) and sampled_at >= $2 and sampled_at < $3
        and kind = 'gpu' and util_pct is not null`,
    [[...ips], new Date(fromMs), new Date(toMs)],
  );
  for (const row of rows) {
    const byMetric = result.get(row.ip) ?? new Map();
    const bySubject = byMetric.get(row.metric) ?? new Map();
    const list = bySubject.get(row.subject) ?? [];
    list.push({ at: Number(row.at_ms), value: row.value });
    bySubject.set(row.subject, list);
    byMetric.set(row.metric, bySubject);
    result.set(row.ip, byMetric);
  }
  return result;
}

interface AlertRow {
  id: string;
  ip: string;
  rule_key: string;
  subject: string;
  severity: 'warning' | 'critical';
  status: 'open' | 'acknowledged' | 'cleared';
  peak_severity: 'warning' | 'critical';
  clear_streak: number;
  suppressed: boolean;
}

/**
 * The non-cleared alerts, and for each (machine, rule, subject) the latest cleared alert whose cooldown still runs.
 * Both sets are small (alerts are rare), so one query reads them all.
 */
export async function readAlertStates(db: Queryable): Promise<AlertState[]> {
  const rows = await db.query<AlertRow>(
    `select id::text, host(machine_ip) as ip, rule_key, subject, severity, status, peak_severity,
            clear_streak::int as clear_streak, false as suppressed
       from app.alerts
      where status <> 'cleared'
     union all
     select * from (
       select distinct on (a.machine_ip, a.rule_key, a.subject)
              a.id::text, host(a.machine_ip), a.rule_key, a.subject, a.severity, a.status, a.peak_severity,
              a.clear_streak::int,
              exists (select 1 from app.alert_events e where e.alert_id = a.id and e.kind = 'suppressed_rebreach')
         from app.alerts a
        where a.status = 'cleared' and a.cooldown_until > now()
        order by a.machine_ip, a.rule_key, a.subject, a.cleared_at desc
     ) cooling`,
  );
  return rows.map((row) => ({
    id: Number(row.id),
    machineIp: row.ip,
    ruleKey: row.rule_key,
    subject: row.subject,
    severity: row.severity,
    status: row.status,
    peakSeverity: row.peak_severity,
    clearStreak: row.clear_streak,
    suppressedNoted: row.suppressed,
  }));
}

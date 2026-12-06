// Dashboard read models D1 to D13 (story E3-10, docs/api/contracts.md section 5). Browser-safe: the web app
// builds against these before the API exists. Every endpoint is read-only except D9 (acknowledge).
//
// Rules: a machine is identified by `{ip}` only (validated by `ipPathParamSchema`, no UUID); an unavailable
// metric is `null` with `available: false`, never 0; an empty history bucket is omitted, never returned as 0.
import {
  ALERT_SEVERITIES,
  ALERT_STATUSES,
  API_BASE_PATH,
  CHART_RANGES,
  GPU_STATUSES,
  MACHINE_STATUSES,
  OS_FAMILIES,
  USER_ROLES,
} from '@smd/shared-types';
import {
  ipAddressSchema,
  ipPathParamSchema,
  pageSchema,
  paginationQueryShape,
  sortOrderSchema,
  timeRangeQuerySchema,
  utcTimestampSchema,
} from '@smd/validation';
import { z } from 'zod';
import { defineEndpoint } from './endpoint.js';
import { userRefSchema } from './enrollment.js';

const BOTH = ['viewer', 'admin'] as const;
const ADMIN = ['admin'] as const;

/** `{ip}` of every machine-scoped route: decoded and validated as a machine IP (E3-3). */
export const machinePathParamsSchema = z.strictObject({
  ip: ipPathParamSchema,
});

/** Alert and recommendation ids are database bigints; in a path they arrive as text. */
export const alertIdSchema = z.number().int().min(1);
export const alertPathParamsSchema = z.strictObject({
  ip: ipPathParamSchema,
  alert_id: z.coerce.number().int().min(1),
});

const nullableNumber = z.number().nullable();
const nullablePct = z.number().min(0).max(100).nullable();
const nullableCount = z.number().int().min(0).nullable();
const nullableTimestamp = utcTimestampSchema.nullable();
const evidenceSchema = z
  .record(z.string(), z.unknown())
  .refine(
    (value) => Object.keys(value).length > 0,
    'Evidence must not be empty.',
  );

// ------------------------------------------------------------------------------------------------ D1, D2

export const MACHINE_SORTS = ['ip', 'hostname', 'last_heartbeat_at'] as const;

/**
 * Why a record is (or is not) receiving heartbeats, derived at read time (E7-5, design 4.4): `active` an active
 * agent holds this IP, `moved` its agent now holds another IP, `revoked` its agent was revoked, `none` no agent
 * was ever enrolled on it. It exposes no `agent_id`.
 */
export const MACHINE_AGENT_STATES = [
  'active',
  'moved',
  'revoked',
  'none',
] as const;

export const machineSummarySchema = z.strictObject({
  cpu_pct: nullablePct,
  mem_used_pct: nullablePct,
  disk_used_pct_max: nullablePct,
  gpu_util_pct: nullablePct,
  open_alerts: z.number().int().min(0),
});

/** Derived state: offline at 45 s without a heartbeat, stale after 24 h, no heartbeat yet is offline. */
export const machineListItemSchema = z.strictObject({
  ip: ipAddressSchema,
  hostname: z.string().nullable(),
  os_family: z.enum(OS_FAMILIES),
  status: z.enum(MACHINE_STATUSES),
  first_seen_at: utcTimestampSchema,
  last_heartbeat_at: nullableTimestamp,
  /** The newest fast sample, or null; shows how fresh the numbers are. */
  last_sample_at: nullableTimestamp,
  summary: machineSummarySchema,
  /** Additive (E7-5): sent by the API, optional so older clients and fixtures stay valid. */
  agent_state: z.enum(MACHINE_AGENT_STATES).optional(),
});
export type MachineListItem = z.infer<typeof machineListItemSchema>;

export const machineListQuerySchema = z.strictObject({
  status: z.enum(MACHINE_STATUSES).optional(),
  os_family: z.enum(OS_FAMILIES).optional(),
  /** IP prefix or hostname substring. */
  q: z.string().min(1).max(64).optional(),
  sort: z.enum(MACHINE_SORTS).default('ip'),
  order: sortOrderSchema.default('asc'),
  ...paginationQueryShape,
});
export const machineListResponseSchema = pageSchema(machineListItemSchema);

/**
 * One association of an agent with this machine's IP, newest first. IPs and times only: never `agent_id`.
 * `previous_ip` is the IP the same agent held just before (null for a first enrollment).
 */
export const machineIpAssociationSchema = z.strictObject({
  assigned_at: utcTimestampSchema,
  ended_at: nullableTimestamp,
  reason: z.enum(['enrollment', 'ip_change', 'reinstall', 'manual']),
  previous_ip: ipAddressSchema.nullable(),
});
export const IP_HISTORY_MAX = 20;

/** Never contains `agent_id` or credential data: viewers cannot read agents. */
export const machineDetailSchema = z.strictObject({
  ...machineListItemSchema.shape,
  os_version: z.string().nullable(),
  arch: z.string().nullable(),
  cpu_model: z.string().nullable(),
  cpu_logical_cores: nullableCount,
  ram_total_bytes: nullableCount,
  is_vm: z.boolean().nullable(),
  capabilities: z.strictObject({
    gpu_status: z.enum(GPU_STATUSES),
    gpu_vendor: z.string().nullable(),
    gpu_count: nullableCount,
    gpu_driver_version: z.string().nullable(),
    has_load_average: z.boolean(),
    detected_at: nullableTimestamp,
  }),
  /** Additive (E7-5). The IP now held by this record's agent when `agent_state` is `moved`, else null. */
  replaced_by_ip: ipAddressSchema.nullable().optional(),
  /** Additive (E7-5). At most `IP_HISTORY_MAX` associations, newest first. */
  ip_history: z
    .array(machineIpAssociationSchema)
    .max(IP_HISTORY_MAX)
    .optional(),
});
export type MachineDetail = z.infer<typeof machineDetailSchema>;

export const machineListContract = defineEndpoint({
  id: 'D1',
  method: 'GET',
  path: `${API_BASE_PATH}/machines`,
  auth: 'session',
  roles: BOTH,
  request: machineListQuerySchema,
  response: machineListResponseSchema,
});

export const machineDetailContract = defineEndpoint({
  id: 'D2',
  method: 'GET',
  path: `${API_BASE_PATH}/machines/{ip}`,
  auth: 'session',
  roles: BOTH,
  request: machinePathParamsSchema,
  response: machineDetailSchema,
});

// ---------------------------------------------------------------------------------------------------- D3

/**
 * A metric group: `available` says whether the machine reports it. When `available` is false every value is
 * null (and every list empty); a single value can still be null while the group is available.
 */
function availableGroup<Shape extends z.ZodRawShape>(shape: Shape) {
  return z
    .strictObject({
      available: z.boolean(),
      sampled_at: nullableTimestamp,
      ...shape,
    })
    .superRefine((group, ctx) => {
      const values: Record<string, unknown> = group;
      if (values['available'] === true) return;
      for (const [key, value] of Object.entries(values)) {
        if (key === 'available') continue;
        const empty = Array.isArray(value)
          ? value.length === 0
          : value === null;
        if (!empty) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'Must be null (or empty) when the group is not available.',
          });
        }
      }
    });
}

const volumeSchema = z.strictObject({
  device: z.string().min(1).max(128),
  used_bytes: nullableCount,
  total_bytes: nullableCount,
  read_bps: nullableCount,
  write_bps: nullableCount,
});
const interfaceSchema = z.strictObject({
  device: z.string().min(1).max(128),
  rx_bps: nullableCount,
  tx_bps: nullableCount,
});
const gpuDeviceSchema = z.strictObject({
  device: z.string().min(1).max(128),
  util_pct: nullablePct,
  mem_used_bytes: nullableCount,
  temp_c: nullableNumber,
});

export const latestMetricsSchema = z.strictObject({
  machine_ip: ipAddressSchema,
  cpu: availableGroup({
    cpu_pct: nullablePct,
    cpu_user_pct: nullablePct,
    cpu_system_pct: nullablePct,
    load_avg_1: nullableNumber,
  }),
  memory: availableGroup({
    used_bytes: nullableCount,
    total_bytes: nullableCount,
    used_pct: nullablePct,
    swap_used_bytes: nullableCount,
  }),
  gpu: availableGroup({
    util_pct: nullablePct,
    mem_used_bytes: nullableCount,
    temp_c: nullableNumber,
    power_w: nullableNumber,
  }),
  disk: availableGroup({
    read_bps: nullableCount,
    write_bps: nullableCount,
    used_pct_max: nullablePct,
    volumes: z.array(volumeSchema),
  }),
  network: availableGroup({
    rx_bps: nullableCount,
    tx_bps: nullableCount,
    interfaces: z.array(interfaceSchema),
  }),
  gpus: z.array(gpuDeviceSchema),
});
export type LatestMetrics = z.infer<typeof latestMetricsSchema>;

export const latestMetricsContract = defineEndpoint({
  id: 'D3',
  method: 'GET',
  path: `${API_BASE_PATH}/machines/{ip}/metrics/latest`,
  auth: 'session',
  roles: BOTH,
  request: machinePathParamsSchema,
  response: latestMetricsSchema,
});

// ---------------------------------------------------------------------------------------------------- D4

export const METRIC_GROUPS = [
  'cpu',
  'memory',
  'gpu',
  'disk',
  'network',
] as const;
export type MetricGroup = (typeof METRIC_GROUPS)[number];

/** `groups=cpu,memory`: a comma list, default all, unknown names rejected, duplicates removed. */
const groupsSchema = z
  .string()
  .optional()
  .transform((value, ctx): MetricGroup[] => {
    if (value === undefined || value === '') return [...METRIC_GROUPS];
    const wanted: MetricGroup[] = [];
    for (const part of value.split(',')) {
      const group = METRIC_GROUPS.find((candidate) => candidate === part);
      if (!group) {
        ctx.addIssue({
          code: 'custom',
          message: `Unknown group "${part.slice(0, 20)}".`,
        });
        return z.NEVER;
      }
      if (!wanted.includes(group)) wanted.push(group);
    }
    return wanted;
  });

/** A preset `range` or an explicit `from` and `to` (E3-5 rules), plus the groups to return. */
export const metricsHistoryQuerySchema = z
  .strictObject({
    range: z.enum(CHART_RANGES).optional(),
    from: utcTimestampSchema.optional(),
    to: utcTimestampSchema.optional(),
    groups: groupsSchema,
  })
  .superRefine((query, ctx) => {
    const result = timeRangeQuerySchema.safeParse({
      range: query.range,
      from: query.from,
      to: query.to,
    });
    if (!result.success) {
      for (const issue of result.error.issues) ctx.addIssue({ ...issue });
    }
  });

const statSchema = z.strictObject({
  avg: nullableNumber,
  min: nullableNumber,
  max: nullableNumber,
});

/**
 * One bucket. `t` is the bucket start; a group's fields are present only when the group was requested and
 * `null` when the machine never reported them in that bucket. A bucket with no data at all is omitted.
 */
export const historyPointSchema = z.strictObject({
  t: utcTimestampSchema,
  cpu_pct: statSchema.optional(),
  mem_used_pct: statSchema.optional(),
  gpu_util_pct: statSchema.optional(),
  disk_used_pct_max: nullableNumber.optional(),
  disk_read_bps: nullableNumber.optional(),
  disk_write_bps: nullableNumber.optional(),
  net_rx_bps: nullableNumber.optional(),
  net_tx_bps: nullableNumber.optional(),
});
export type HistoryPoint = z.infer<typeof historyPointSchema>;

export const metricsHistorySchema = z
  .strictObject({
    machine_ip: ipAddressSchema,
    from: utcTimestampSchema,
    to: utcTimestampSchema,
    bucket_seconds: z.number().int().min(5),
    source: z.enum(['raw', 'rollup']),
    points: z.array(historyPointSchema),
  })
  .superRefine((history, ctx) => {
    for (let i = 1; i < history.points.length; i += 1) {
      const previous = history.points[i - 1]?.t ?? '';
      const current = history.points[i]?.t ?? '';
      if (current <= previous) {
        ctx.addIssue({
          code: 'custom',
          path: ['points', i, 't'],
          message: 'Points must be in ascending order of t.',
        });
      }
    }
  });
export type MetricsHistory = z.infer<typeof metricsHistorySchema>;

/**
 * A gap is two consecutive buckets more than `bucketSeconds` apart (the missing buckets are omitted, never
 * returned as 0). Charts draw a break there.
 */
export function detectGaps(
  points: readonly { readonly t: string }[],
  bucketSeconds: number,
): { readonly after: string; readonly before: string }[] {
  const gaps: { after: string; before: string }[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const previous = points[i - 1];
    const current = points[i];
    if (!previous || !current) continue;
    const delta = (Date.parse(current.t) - Date.parse(previous.t)) / 1000;
    if (delta > bucketSeconds)
      gaps.push({ after: previous.t, before: current.t });
  }
  return gaps;
}

export const metricsHistoryContract = defineEndpoint({
  id: 'D4',
  method: 'GET',
  path: `${API_BASE_PATH}/machines/{ip}/metrics/history`,
  auth: 'session',
  roles: BOTH,
  request: metricsHistoryQuerySchema,
  response: metricsHistorySchema,
});

// ------------------------------------------------------------------------------------------------ D5, D6

const rankedProcessSchema = z.strictObject({
  rank: z.number().int().min(1),
  pid: z.number().int().min(1),
  name: z.string().min(1).max(255),
  cpu_pct: z.number().min(0).nullable(),
  mem_bytes: nullableCount,
});

export const topProcessesQuerySchema = z.strictObject({
  /** The newest snapshot at or before this time; default newest. */
  at: utcTimestampSchema.optional(),
});
export const topProcessesViewSchema = z.strictObject({
  machine_ip: ipAddressSchema,
  /** After 24 h snapshots are one per minute, so this can be up to a minute earlier than `at`. */
  sampled_at: utcTimestampSchema,
  by_cpu: z.array(rankedProcessSchema),
  by_memory: z.array(rankedProcessSchema),
});
export type TopProcessesView = z.infer<typeof topProcessesViewSchema>;

export const INVENTORY_SORTS = ['cpu_pct', 'mem_bytes', 'name', 'pid'] as const;
export const inventoryQuerySchema = z.strictObject({
  sort: z.enum(INVENTORY_SORTS).default('cpu_pct'),
  order: sortOrderSchema.default('desc'),
  ...paginationQueryShape,
});
export const inventoryItemSchema = z.strictObject({
  pid: z.number().int().min(1),
  name: z.string().min(1).max(255),
  cpu_pct: z.number().min(0).nullable(),
  mem_bytes: nullableCount,
  started_at: nullableTimestamp,
});
/** The cursor is tied to one `captured_at`: a newer inventory makes the next page `cursor_expired`. */
export const inventoryViewSchema = z.strictObject({
  machine_ip: ipAddressSchema,
  captured_at: utcTimestampSchema,
  process_count: z.number().int().min(0),
  items: z.array(inventoryItemSchema),
  next_cursor: z.string().nullable(),
});
export type InventoryView = z.infer<typeof inventoryViewSchema>;

export const topProcessesViewContract = defineEndpoint({
  id: 'D5',
  method: 'GET',
  path: `${API_BASE_PATH}/machines/{ip}/processes/top`,
  auth: 'session',
  roles: BOTH,
  request: topProcessesQuerySchema,
  response: topProcessesViewSchema,
});

export const inventoryViewContract = defineEndpoint({
  id: 'D6',
  method: 'GET',
  path: `${API_BASE_PATH}/machines/{ip}/processes/inventory`,
  auth: 'session',
  roles: BOTH,
  request: inventoryQuerySchema,
  response: inventoryViewSchema,
});

// ------------------------------------------------------------------------------------- D7 to D9, alerts

/** `active` returns open and acknowledged alerts together. */
export const ALERT_STATUS_FILTERS = [...ALERT_STATUSES, 'active'] as const;

export const alertSchema = z.strictObject({
  id: alertIdSchema,
  machine_ip: ipAddressSchema,
  rule_key: z.string().min(1).max(64),
  severity: z.enum(ALERT_SEVERITIES),
  status: z.enum(ALERT_STATUSES),
  opened_at: utcTimestampSchema,
  acknowledged_at: nullableTimestamp,
  acknowledged_by: userRefSchema.nullable(),
  cleared_at: nullableTimestamp,
  /**
   * What the alert is about when a machine can have several: the volume (`C:`, `/data`) of a disk alert or the GPU
   * index of a GPU alert. `null` for machine-wide rules (CPU, RAM, offline). Added in E9-2.
   */
  subject: z.string().max(128).nullable().optional(),
  /** The values that triggered the alert. */
  evidence: evidenceSchema,
});
export type Alert = z.infer<typeof alertSchema>;

const alertFilterShape = {
  status: z.enum(ALERT_STATUS_FILTERS).optional(),
  severity: z.enum(ALERT_SEVERITIES).optional(),
  rule_key: z.string().min(1).max(64).optional(),
  ...paginationQueryShape,
};
/** D7: alerts across machines, newest first. */
export const alertsQuerySchema = z.strictObject({
  ...alertFilterShape,
  machine_ip: ipAddressSchema.optional(),
});
/** D8: alerts of one machine. */
export const machineAlertsQuerySchema = z.strictObject(alertFilterShape);
export const alertsResponseSchema = pageSchema(alertSchema);

export const alertsContract = defineEndpoint({
  id: 'D7',
  method: 'GET',
  path: `${API_BASE_PATH}/alerts`,
  auth: 'session',
  roles: BOTH,
  request: alertsQuerySchema,
  response: alertsResponseSchema,
});

export const machineAlertsContract = defineEndpoint({
  id: 'D8',
  method: 'GET',
  path: `${API_BASE_PATH}/machines/{ip}/alerts`,
  auth: 'session',
  roles: BOTH,
  request: machineAlertsQuerySchema,
  response: alertsResponseSchema,
});

/**
 * D9: the only state-changing alert action in release 1 (no mute, no escalation). No body. Acknowledging an
 * acknowledged alert is `200` unchanged; a cleared alert is `409 alert_already_cleared`.
 */
export const acknowledgeAlertContract = defineEndpoint({
  id: 'D9',
  method: 'POST',
  path: `${API_BASE_PATH}/machines/{ip}/alerts/{alert_id}/acknowledge`,
  auth: 'session',
  roles: ADMIN,
  request: alertPathParamsSchema,
  response: alertSchema,
});

// ------------------------------------------------------------------------------ D10, D11, recommendations

export const recommendationSchema = z.strictObject({
  id: alertIdSchema,
  machine_ip: ipAddressSchema,
  alert_id: alertIdSchema.nullable(),
  rule_key: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
  detail: z.string().nullable(),
  /** Never empty: a recommendation always shows what triggered it. */
  evidence: evidenceSchema,
  created_at: utcTimestampSchema,
  resolved_at: nullableTimestamp,
});
export type Recommendation = z.infer<typeof recommendationSchema>;

const recommendationFilterShape = {
  alert_id: z.coerce.number().int().min(1).optional(),
  resolved: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  ...paginationQueryShape,
};
export const recommendationsQuerySchema = z.strictObject({
  ...recommendationFilterShape,
  machine_ip: ipAddressSchema.optional(),
});
export const machineRecommendationsQuerySchema = z.strictObject(
  recommendationFilterShape,
);
export const recommendationsResponseSchema = pageSchema(recommendationSchema);

export const recommendationsContract = defineEndpoint({
  id: 'D10',
  method: 'GET',
  path: `${API_BASE_PATH}/recommendations`,
  auth: 'session',
  roles: BOTH,
  request: recommendationsQuerySchema,
  response: recommendationsResponseSchema,
});

export const machineRecommendationsContract = defineEndpoint({
  id: 'D11',
  method: 'GET',
  path: `${API_BASE_PATH}/machines/{ip}/recommendations`,
  auth: 'session',
  roles: BOTH,
  request: machineRecommendationsQuerySchema,
  response: recommendationsResponseSchema,
});

// ---------------------------------------------------------------------------------------- D12, D13

/** An alert rule and its thresholds (thresholds are nullable: a rule may have only one). */
export const alertRuleSchema = z.strictObject({
  rule_key: z.string().min(1).max(64),
  metric: z.string().min(1),
  warning_threshold: z.number().nullable(),
  critical_threshold: z.number().nullable(),
  window_seconds: z.number().int().min(0),
  clear_points: z.number().int().min(1),
  cooldown_seconds: z.number().int().min(0),
  enabled: z.boolean(),
  /** Increases on every real change; an alert carries the version that triggered it. Added in E9-2. */
  version: z.number().int().min(1).optional(),
});
export type AlertRule = z.infer<typeof alertRuleSchema>;
export const alertRulesResponseSchema = z.strictObject({
  items: z.array(alertRuleSchema),
});

export const alertRulesContract = defineEndpoint({
  id: 'D12',
  method: 'GET',
  path: `${API_BASE_PATH}/alert-rules`,
  auth: 'session',
  roles: BOTH,
  response: alertRulesResponseSchema,
});

/** The web app uses the role to decide which actions to show; the API still enforces roles itself. */
export const meSchema = z.strictObject({
  user_id: z.uuid(),
  role: z.enum(USER_ROLES),
  display_name: z.string().nullable(),
});
export type Me = z.infer<typeof meSchema>;

export const meContract = defineEndpoint({
  id: 'D13',
  method: 'GET',
  path: `${API_BASE_PATH}/me`,
  auth: 'session',
  roles: BOTH,
  response: meSchema,
});

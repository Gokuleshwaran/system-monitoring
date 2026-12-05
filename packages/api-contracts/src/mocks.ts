// Mock data for the dashboard read models (story E3-10). Lets the web app build and type-check against the
// contracts before the API exists. Every value goes through its schema, so a mock that drifts from the
// contract fails when it is evaluated. Addresses are from the reserved documentation ranges (RFC 5737);
// no real host, credential or token appears here.
import { DEFAULT_AGENT_CONFIG } from './config.js';
import {
  alertRulesResponseSchema,
  alertsResponseSchema,
  inventoryViewSchema,
  latestMetricsSchema,
  machineDetailSchema,
  machineListResponseSchema,
  meSchema,
  metricsHistorySchema,
  recommendationsResponseSchema,
  topProcessesViewSchema,
} from './dashboard.js';
import { defaultConfigSchema, machineConfigSchema } from './settings.js';

const T0 = '2026-12-03T10:15:00.000Z';
const USER_ID = '6f1c1c5e-8a2b-4d27-9d3e-0a1b2c3d4e5f';

export const mockMachineList = machineListResponseSchema.parse({
  items: [
    {
      ip: '192.0.2.10',
      hostname: 'web-01',
      os_family: 'linux',
      status: 'online',
      first_seen_at: '2026-11-30T08:00:00.000Z',
      last_heartbeat_at: T0,
      last_sample_at: T0,
      summary: {
        cpu_pct: 12.5,
        mem_used_pct: 41.2,
        disk_used_pct_max: 63,
        gpu_util_pct: null,
        open_alerts: 0,
      },
      agent_state: 'active',
    },
    {
      ip: '192.0.2.20',
      hostname: null,
      os_family: 'windows',
      status: 'offline',
      first_seen_at: '2026-12-01T08:00:00.000Z',
      last_heartbeat_at: '2026-12-03T09:00:00.000Z',
      last_sample_at: null,
      summary: {
        cpu_pct: null,
        mem_used_pct: null,
        disk_used_pct_max: null,
        gpu_util_pct: null,
        open_alerts: 1,
      },
      agent_state: 'moved',
    },
  ],
  next_cursor: null,
});

const firstMachine = mockMachineList.items[0];
if (!firstMachine) throw new Error('mock machine list is empty');

export const mockMachineDetail = machineDetailSchema.parse({
  ...firstMachine,
  os_version: 'Ubuntu 24.04',
  arch: 'x64',
  cpu_model: 'Example CPU',
  cpu_logical_cores: 8,
  ram_total_bytes: 17179869184,
  is_vm: true,
  capabilities: {
    gpu_status: 'unsupported',
    gpu_vendor: null,
    gpu_count: null,
    gpu_driver_version: null,
    has_load_average: true,
    detected_at: T0,
  },
  replaced_by_ip: null,
  ip_history: [
    {
      assigned_at: '2026-11-30T08:00:00.000Z',
      ended_at: null,
      reason: 'enrollment',
      previous_ip: null,
    },
  ],
});

export const mockLatestMetrics = latestMetricsSchema.parse({
  machine_ip: '192.0.2.10',
  cpu: {
    available: true,
    sampled_at: T0,
    cpu_pct: 12.5,
    cpu_user_pct: 8,
    cpu_system_pct: 4.5,
    load_avg_1: 0.4,
  },
  memory: {
    available: true,
    sampled_at: T0,
    used_bytes: 7000000000,
    total_bytes: 17179869184,
    used_pct: 40.7,
    swap_used_bytes: 0,
  },
  // No supported GPU: unavailable, so every value is null and never 0.
  gpu: {
    available: false,
    sampled_at: null,
    util_pct: null,
    mem_used_bytes: null,
    temp_c: null,
    power_w: null,
  },
  disk: {
    available: true,
    sampled_at: T0,
    read_bps: 1000,
    write_bps: 2000,
    used_pct_max: 63,
    volumes: [
      {
        device: '/',
        used_bytes: 67645734912,
        total_bytes: 107374182400,
        read_bps: 1000,
        write_bps: 2000,
      },
    ],
  },
  network: {
    available: true,
    sampled_at: T0,
    rx_bps: 20000,
    tx_bps: 8000,
    interfaces: [{ device: 'eth0', rx_bps: 20000, tx_bps: 8000 }],
  },
  gpus: [],
});

/** Three buckets with a one-bucket gap between the second and the third (the empty bucket is omitted). */
export const mockMetricsHistory = metricsHistorySchema.parse({
  machine_ip: '192.0.2.10',
  from: '2026-12-03T10:00:00.000Z',
  to: T0,
  bucket_seconds: 300,
  source: 'raw',
  points: [
    {
      t: '2026-12-03T10:00:00.000Z',
      cpu_pct: { avg: 10, min: 5, max: 20 },
      mem_used_pct: { avg: 40, min: 39, max: 41 },
    },
    {
      t: '2026-12-03T10:05:00.000Z',
      cpu_pct: { avg: 11, min: 6, max: 18 },
      mem_used_pct: { avg: 40, min: 40, max: 41 },
    },
    {
      t: '2026-12-03T10:15:00.000Z',
      cpu_pct: { avg: 12, min: 7, max: 19 },
      mem_used_pct: { avg: 41, min: 40, max: 42 },
    },
  ],
});

export const mockTopProcesses = topProcessesViewSchema.parse({
  machine_ip: '192.0.2.10',
  sampled_at: T0,
  by_cpu: [
    { rank: 1, pid: 4242, name: 'node', cpu_pct: 35.5, mem_bytes: 250000000 },
  ],
  by_memory: [
    { rank: 1, pid: 1313, name: 'postgres', cpu_pct: 2, mem_bytes: 900000000 },
  ],
});

export const mockInventory = inventoryViewSchema.parse({
  machine_ip: '192.0.2.10',
  captured_at: T0,
  process_count: 2,
  items: [
    {
      pid: 4242,
      name: 'node',
      cpu_pct: 35.5,
      mem_bytes: 250000000,
      started_at: '2026-12-03T08:00:00.000Z',
    },
    { pid: 1, name: 'init', cpu_pct: 0, mem_bytes: 4000000, started_at: null },
  ],
  next_cursor: null,
});

export const mockAlerts = alertsResponseSchema.parse({
  items: [
    {
      id: 7,
      machine_ip: '192.0.2.20',
      rule_key: 'cpu_high',
      severity: 'critical',
      status: 'open',
      opened_at: '2026-12-03T09:30:00.000Z',
      acknowledged_at: null,
      acknowledged_by: null,
      cleared_at: null,
      evidence: { cpu_pct: 97.1, window_seconds: 300 },
    },
  ],
  next_cursor: null,
});

export const mockRecommendations = recommendationsResponseSchema.parse({
  items: [
    {
      id: 3,
      machine_ip: '192.0.2.20',
      alert_id: 7,
      rule_key: 'cpu_high',
      title: 'CPU has been above 95% for 5 minutes',
      detail: 'Check the top processes for a runaway task.',
      evidence: { cpu_pct: 97.1, top_process: 'node' },
      created_at: '2026-12-03T09:30:05.000Z',
      resolved_at: null,
    },
  ],
  next_cursor: null,
});

export const mockAlertRules = alertRulesResponseSchema.parse({
  items: [
    {
      rule_key: 'cpu_high',
      metric: 'cpu_pct',
      warning_threshold: 85,
      critical_threshold: 95,
      window_seconds: 300,
      clear_points: 5,
      cooldown_seconds: 900,
      enabled: true,
    },
  ],
});

export const mockMe = meSchema.parse({
  user_id: USER_ID,
  role: 'viewer',
  display_name: 'Example Viewer',
});

export const mockMachineConfig = machineConfigSchema.parse({
  machine_ip: '192.0.2.10',
  overrides: { top_n: 30, intervals_s: { cpu_mem: null } },
  effective: { ...DEFAULT_AGENT_CONFIG, top_n: 30 },
  effective_version: 2,
  updated_at: T0,
  updated_by: { user_id: USER_ID, display_name: 'Example Admin' },
});

export const mockDefaultConfig = defaultConfigSchema.parse({
  config: DEFAULT_AGENT_CONFIG,
  config_version: 1,
  updated_at: null,
  updated_by: null,
});

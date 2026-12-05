// Shared contract fixtures (story E3-11). The same valid and invalid payloads are replayed by the contract
// package, the API and the agent, so a schema change that would break either side fails in all three.
//
// Rules for everything in this file: addresses come from the documentation ranges (RFC 5737), plus the
// malformed literals the invalid fixtures need to prove rejection; every token or credential value starts with
// `fixture_`; nothing here is a real host, user or secret. Browser-safe: no Node.js imports.
import { MAX_INVENTORY_PROCESSES } from '@smd/shared-types';
import { DEFAULT_AGENT_CONFIG } from '../config.js';
import {
  alertRulesContract,
  alertsContract,
  inventoryViewContract,
  latestMetricsContract,
  machineDetailContract,
  machineListContract,
  meContract,
  metricsHistoryContract,
  recommendationsContract,
  topProcessesViewContract,
} from '../dashboard.js';
import { enrollContract, rotateOwnCredentialContract } from '../enrollment.js';
import { heartbeatContract } from '../heartbeat.js';
import { metricsContract, parseMetricsBatch } from '../metrics.js';
import {
  mockAlertRules,
  mockAlerts,
  mockDefaultConfig,
  mockInventory,
  mockLatestMetrics,
  mockMachineConfig,
  mockMachineDetail,
  mockMachineList,
  mockMe,
  mockMetricsHistory,
  mockRecommendations,
  mockTopProcesses,
} from '../mocks.js';
import { zodErrorToFieldErrors } from '../problem.js';
import {
  parseProcessInventory,
  parseTopProcesses,
  processInventoryContract,
  topProcessesContract,
} from '../processes.js';
import { ALL_CONTRACTS } from '../roles.js';
import {
  defaultConfigContract,
  machineConfigContract,
  patchAlertRuleContract,
  updateDefaultConfigContract,
  updateMachineConfigContract,
} from '../settings.js';

/** The server clock the fixtures assume (the metrics sample-time window is relative to it). */
export const FIXTURE_NOW = new Date('2026-12-03T10:15:30.000Z');
const AT = '2026-12-03T10:15:00.000Z';
const BATCH_ID = '0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b11';
const IP = '192.0.2.11';

export type FixtureSide = 'request' | 'response';

export interface ValidFixture {
  readonly name: string;
  /** The endpoint id, for example `A3`. */
  readonly contract: string;
  readonly side: FixtureSide;
  readonly value: unknown;
}

export interface InvalidFixture extends ValidFixture {
  /** The field the error must name, in the `path` notation of problem details (`$` is the whole body). */
  readonly path: string;
  /** The error code on that field. */
  readonly code: string;
  /** The machine's configured top-N, for the top-process fixtures. Defaults to 20. */
  readonly topN?: number;
}

const entry = (i: number, extra: Record<string, unknown> = {}) => ({
  pid: i + 1,
  name: `proc-${i}`,
  cpu_pct: 1.5,
  mem_bytes: 1_000_000,
  ...extra,
});
const entries = (n: number) => Array.from({ length: n }, (_, i) => entry(i));
const fast = (offsetSeconds = 0, extra: Record<string, unknown> = {}) => ({
  sample_time: new Date(
    FIXTURE_NOW.getTime() + offsetSeconds * 1000,
  ).toISOString(),
  cpu_pct: 12.5,
  mem_used_bytes: 6_000_000_000,
  mem_total_bytes: 17_179_869_184,
  ...extra,
});
const batch = (overrides: Record<string, unknown> = {}) => ({
  batch_id: BATCH_ID,
  sent_at: FIXTURE_NOW.toISOString(),
  reported_ip: IP,
  fast: [fast(-6), fast(-4), fast(-2)],
  ...overrides,
});
const topRequest = (overrides: Record<string, unknown> = {}) => ({
  batch_id: BATCH_ID,
  sent_at: AT,
  reported_ip: IP,
  snapshots: [{ sample_time: AT, by_cpu: entries(3), by_memory: entries(3) }],
  ...overrides,
});
const inventoryRequest = (overrides: Record<string, unknown> = {}) => ({
  batch_id: BATCH_ID,
  sent_at: AT,
  reported_ip: IP,
  captured_at: AT,
  processes: [{ ...entry(0), started_at: AT }],
  ...overrides,
});
const heartbeat = (overrides: Record<string, unknown> = {}) => ({
  reported_ip: IP,
  agent_version: '0.1.0',
  uptime_seconds: 3600,
  sent_at: AT,
  config_version: 3,
  queue: {
    depth_batches: 0,
    size_bytes: 0,
    oldest_sample_at: null,
    dropped_samples_total: 0,
  },
  capabilities: {
    gpu_status: 'unsupported',
    gpu_vendor: null,
    gpu_count: null,
    gpu_driver_version: null,
    has_load_average: true,
  },
  ...overrides,
});
const enrollRequest = (extra: Record<string, unknown> = {}) => ({
  enrollment_token: 'fixture_enrollment_token',
  reported_ip: IP,
  agent_version: '0.1.0',
  os_family: 'linux',
  ...extra,
});

const valid = (
  name: string,
  contract: string,
  side: FixtureSide,
  value: unknown,
): ValidFixture => ({ name, contract, side, value });

export const validFixtures: readonly ValidFixture[] = [
  // Agent requests.
  valid('enroll request', enrollContract.id, 'request', enrollRequest()),
  valid('heartbeat request', heartbeatContract.id, 'request', heartbeat()),
  valid(
    'rotate own credential request',
    rotateOwnCredentialContract.id,
    'request',
    { new_credential_hash: 'a'.repeat(64) },
  ),
  valid(
    'rotate own credential response',
    rotateOwnCredentialContract.id,
    'response',
    { rotation_expires_at: AT },
  ),
  valid('metrics batch of 3 samples', metricsContract.id, 'request', batch()),
  valid(
    'metrics batch with slow and device samples',
    metricsContract.id,
    'request',
    batch({
      slow: [{ sample_time: fast(-2).sample_time, net_rx_bps: 20000 }],
      devices: [
        {
          sample_time: fast(-2).sample_time,
          kind: 'disk',
          device: '/',
          used_bytes: 5,
          total_bytes: 10,
        },
      ],
    }),
  ),
  valid(
    'top processes request',
    topProcessesContract.id,
    'request',
    topRequest(),
  ),
  valid(
    'process inventory request',
    processInventoryContract.id,
    'request',
    inventoryRequest(),
  ),
  // Agent responses.
  valid('heartbeat response', heartbeatContract.id, 'response', {
    server_time: AT,
    machine_ip: IP,
    ip_changed: false,
    config_version: 3,
    required_action: 'none',
  }),
  valid('metrics acknowledgement', metricsContract.id, 'response', {
    batch_id: BATCH_ID,
    already_accepted: false,
    accepted: { fast: 3, slow: 0, devices: 0 },
    duplicate_samples: 0,
    server_time: AT,
  }),
  valid('top processes acknowledgement', topProcessesContract.id, 'response', {
    batch_id: BATCH_ID,
    already_accepted: false,
    accepted: 1,
    duplicate_samples: 0,
    server_time: AT,
  }),
  valid('inventory acknowledgement', processInventoryContract.id, 'response', {
    batch_id: BATCH_ID,
    already_accepted: true,
    process_count: 1,
    server_time: AT,
  }),
  // Settings requests.
  valid('machine config overrides', updateMachineConfigContract.id, 'request', {
    top_n: 30,
    intervals_s: { cpu_mem: null },
  }),
  valid(
    'default config',
    updateDefaultConfigContract.id,
    'request',
    DEFAULT_AGENT_CONFIG,
  ),
  valid('alert rule patch', patchAlertRuleContract.id, 'request', {
    warning_threshold: 80,
    critical_threshold: 90,
  }),
  // Dashboard and settings responses (the same data the web app builds against).
  valid('machine list', machineListContract.id, 'response', mockMachineList),
  valid(
    'machine detail',
    machineDetailContract.id,
    'response',
    mockMachineDetail,
  ),
  valid(
    'latest metrics',
    latestMetricsContract.id,
    'response',
    mockLatestMetrics,
  ),
  valid(
    'metrics history with a gap',
    metricsHistoryContract.id,
    'response',
    mockMetricsHistory,
  ),
  valid(
    'top processes view',
    topProcessesViewContract.id,
    'response',
    mockTopProcesses,
  ),
  valid(
    'process inventory view',
    inventoryViewContract.id,
    'response',
    mockInventory,
  ),
  valid('alerts', alertsContract.id, 'response', mockAlerts),
  valid(
    'recommendations',
    recommendationsContract.id,
    'response',
    mockRecommendations,
  ),
  valid('alert rules', alertRulesContract.id, 'response', mockAlertRules),
  valid('current user', meContract.id, 'response', mockMe),
  valid(
    'machine config',
    machineConfigContract.id,
    'response',
    mockMachineConfig,
  ),
  valid(
    'default config response',
    defaultConfigContract.id,
    'response',
    mockDefaultConfig,
  ),
];

const invalid = (
  name: string,
  contract: string,
  side: FixtureSide,
  value: unknown,
  path: string,
  code: string,
  topN?: number,
): InvalidFixture => ({
  name,
  contract,
  side,
  value,
  path,
  code,
  ...(topN === undefined ? {} : { topN }),
});

export const invalidFixtures: readonly InvalidFixture[] = [
  invalid(
    'rotate with a plaintext credential instead of its hash',
    rotateOwnCredentialContract.id,
    'request',
    { new_credential_hash: 'fixture_plaintext_credential_not_a_digest' },
    'new_credential_hash',
    'invalid_format',
  ),
  // Unknown fields: the privacy rule (no machine or agent identity, command lines or environment in payloads).
  invalid(
    'enroll with a machine_id',
    enrollContract.id,
    'request',
    enrollRequest({ machine_id: 'x' }),
    'machine_id',
    'unrecognized_key',
  ),
  invalid(
    'enroll without a token',
    enrollContract.id,
    'request',
    { reported_ip: IP, agent_version: '0.1.0', os_family: 'linux' },
    'enrollment_token',
    'invalid_type',
  ),
  invalid(
    'enroll with a malformed IP',
    enrollContract.id,
    'request',
    enrollRequest({ reported_ip: '999.1.1.1' }),
    'reported_ip',
    'ip_malformed',
  ),
  invalid(
    'heartbeat with an agent_id in the body',
    heartbeatContract.id,
    'request',
    heartbeat({ agent_id: 'x' }),
    'agent_id',
    'unrecognized_key',
  ),
  invalid(
    'metrics batch with a machine_id',
    metricsContract.id,
    'request',
    batch({ machine_id: 'x' }),
    'machine_id',
    'unrecognized_key',
  ),
  invalid(
    'metrics batch with a CPU above 100',
    metricsContract.id,
    'request',
    batch({ fast: [fast(-2, { cpu_pct: 101 })] }),
    'fast[0].cpu_pct',
    'too_big',
  ),
  invalid(
    'metrics batch with no samples',
    metricsContract.id,
    'request',
    batch({ fast: [] }),
    '$',
    'empty_batch',
  ),
  invalid(
    'metrics batch from the future',
    metricsContract.id,
    'request',
    batch({ fast: [fast(600)] }),
    'fast[0].sample_time',
    'sample_in_future',
  ),
  invalid(
    'metrics batch older than 30 days',
    metricsContract.id,
    'request',
    batch({ fast: [fast(-31 * 24 * 3600)] }),
    'fast[0].sample_time',
    'sample_too_old',
  ),
  invalid(
    'top processes with a command line',
    topProcessesContract.id,
    'request',
    topRequest({
      snapshots: [
        {
          sample_time: AT,
          by_cpu: [entry(0, { command_line: 'x' })],
          by_memory: entries(1),
        },
      ],
    }),
    'snapshots[0].by_cpu[0].command_line',
    'unrecognized_key',
  ),
  invalid(
    'top processes with a negative CPU',
    topProcessesContract.id,
    'request',
    topRequest({
      snapshots: [
        {
          sample_time: AT,
          by_cpu: [entry(0, { cpu_pct: -1 })],
          by_memory: entries(1),
        },
      ],
    }),
    'snapshots[0].by_cpu[0].cpu_pct',
    'too_small',
  ),
  invalid(
    'top processes longer than the top-N',
    topProcessesContract.id,
    'request',
    topRequest({
      snapshots: [
        { sample_time: AT, by_cpu: entries(6), by_memory: entries(1) },
      ],
    }),
    'snapshots[0].by_cpu',
    'top_n_exceeded',
    5,
  ),
  invalid(
    'inventory with an environment field',
    processInventoryContract.id,
    'request',
    inventoryRequest({ processes: [{ ...entry(0), environment: 'x' }] }),
    'processes[0].environment',
    'unrecognized_key',
  ),
  invalid(
    'inventory over the process limit',
    processInventoryContract.id,
    'request',
    inventoryRequest({ processes: entries(MAX_INVENTORY_PROCESSES + 1) }),
    'processes',
    'batch_too_large',
  ),
  invalid(
    'machine config below the interval floor',
    updateMachineConfigContract.id,
    'request',
    { intervals_s: { cpu_mem: 0 } },
    'intervals_s.cpu_mem',
    'too_small',
  ),
  invalid(
    'alert rule patch with no field',
    patchAlertRuleContract.id,
    'request',
    {},
    '$',
    'custom',
  ),
  invalid(
    'alert rule patch with warning above critical',
    patchAlertRuleContract.id,
    'request',
    { warning_threshold: 95, critical_threshold: 90 },
    'warning_threshold',
    'custom',
  ),
  invalid(
    'alert rule patch changing the metric',
    patchAlertRuleContract.id,
    'request',
    { metric: 'mem_used_pct' },
    'metric',
    'unrecognized_key',
  ),
  // Responses: an unavailable metric must be null, never 0.
  invalid(
    'latest metrics with a zero for an unavailable GPU',
    latestMetricsContract.id,
    'response',
    {
      ...mockLatestMetrics,
      gpu: { ...mockLatestMetrics.gpu, util_pct: 0 },
    },
    'gpu.util_pct',
    'custom',
  ),
  invalid(
    'machine list with an unknown status',
    machineListContract.id,
    'response',
    {
      ...mockMachineList,
      items: [{ ...mockMachineList.items[0], status: 'sleeping' }],
    },
    'items[0].status',
    'invalid_value',
  ),
];

export type FixtureOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly errors: readonly { path: string; code: string }[];
    };

/**
 * Validates a fixture the way the API (requests) or the dashboard client (responses) does. Agent request
 * bodies go through the same parse helpers the API uses, so the size, count and clock rules apply too.
 */
export function validateFixture(
  fixture: ValidFixture & { readonly topN?: number },
): FixtureOutcome {
  const contract = ALL_CONTRACTS.find((item) => item.id === fixture.contract);
  if (!contract) throw new Error(`Unknown contract ${fixture.contract}`);
  if (fixture.side === 'request') {
    const parsed =
      contract.id === metricsContract.id
        ? parseMetricsBatch(fixture.value, FIXTURE_NOW)
        : contract.id === topProcessesContract.id
          ? parseTopProcesses(fixture.value, fixture.topN)
          : contract.id === processInventoryContract.id
            ? parseProcessInventory(fixture.value)
            : undefined;
    if (parsed)
      return parsed.ok ? { ok: true } : { ok: false, errors: parsed.errors };
  }
  const schema =
    fixture.side === 'request' ? contract.request : contract.response;
  if (!schema) throw new Error(`${contract.id} has no ${fixture.side} schema`);
  const result = schema.safeParse(fixture.value);
  return result.success
    ? { ok: true }
    : { ok: false, errors: zodErrorToFieldErrors(result.error) };
}

/** Failures of the whole fixture set, as readable lines. Empty means every fixture behaves as declared. */
export function runFixtureChecks(): string[] {
  const failures: string[] = [];
  for (const fixture of validFixtures) {
    const outcome = validateFixture(fixture);
    if (!outcome.ok) {
      const first = outcome.errors[0];
      failures.push(
        `valid "${fixture.name}" was rejected at ${first?.path ?? '?'} (${first?.code ?? '?'})`,
      );
    }
  }
  for (const fixture of invalidFixtures) {
    const outcome = validateFixture(fixture);
    if (outcome.ok) {
      failures.push(`invalid "${fixture.name}" was accepted`);
    } else if (
      !outcome.errors.some(
        (error) => error.path === fixture.path && error.code === fixture.code,
      )
    ) {
      failures.push(
        `invalid "${fixture.name}" expected ${fixture.code} at ${fixture.path}, got ${outcome.errors
          .map((error) => `${error.code} at ${error.path}`)
          .join(', ')}`,
      );
    }
  }
  return failures;
}

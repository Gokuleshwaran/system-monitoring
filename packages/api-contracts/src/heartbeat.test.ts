import { describe, expect, it } from 'vitest';
import {
  AGENT_ID_HEADER,
  DEFAULT_AGENT_CONFIG,
  HEARTBEAT_FAILURE_OUTCOMES,
  agentConfigSchema,
  enrollResponseSchema,
  estimateClockSkewMs,
  heartbeatContract,
  heartbeatRequestSchema,
  heartbeatResponseSchema,
  shouldIncludeConfig,
} from './index.js';

const AT = '2026-12-03T10:15:00.000Z';

const heartbeat = (overrides: Record<string, unknown> = {}) => ({
  reported_ip: '10.0.0.11',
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

const response = (overrides: Record<string, unknown> = {}) => ({
  server_time: AT,
  machine_ip: '10.0.0.11',
  ip_changed: false,
  config_version: 3,
  required_action: 'none',
  ...overrides,
});

const config = (patch: Record<string, unknown> = {}) => ({
  ...DEFAULT_AGENT_CONFIG,
  intervals_s: {
    ...DEFAULT_AGENT_CONFIG.intervals_s,
    ...patch,
  },
});

describe('A2 heartbeat contract', () => {
  it('is an agent POST under /api/v1/agent', () => {
    expect(heartbeatContract.method).toBe('POST');
    expect(heartbeatContract.path).toBe('/api/v1/agent/heartbeat');
    expect(heartbeatContract.auth).toBe('agent');
    expect(AGENT_ID_HEADER).toBe('X-Agent-Id');
  });

  // AC1
  it('includes agent version, queue depth and capability flags', () => {
    expect(heartbeatRequestSchema.safeParse(heartbeat()).success).toBe(true);
    for (const missing of ['agent_version', 'queue', 'capabilities']) {
      expect(
        heartbeatRequestSchema.safeParse(heartbeat({ [missing]: undefined }))
          .success,
        missing,
      ).toBe(false);
    }
    expect(
      heartbeatRequestSchema.safeParse(
        heartbeat({ queue: { ...heartbeat().queue, depth_batches: -1 } }),
      ).success,
    ).toBe(false);
    expect(
      heartbeatRequestSchema.safeParse(
        heartbeat({
          capabilities: { ...heartbeat().capabilities, gpu_status: 'maybe' },
        }),
      ).success,
    ).toBe(false);
  });

  it('accepts optional host details and rejects unknown fields and bad IPs', () => {
    expect(
      heartbeatRequestSchema.safeParse(
        heartbeat({
          system: { hostname: 'web-01', os_version: 'Ubuntu 24.04' },
        }),
      ).success,
    ).toBe(true);
    expect(
      heartbeatRequestSchema.safeParse(heartbeat({ machine_id: 'x' })).success,
    ).toBe(false);
    expect(
      heartbeatRequestSchema.safeParse(
        heartbeat({ reported_ip: '169.254.1.1' }),
      ).success,
    ).toBe(false);
  });

  it('accepts a valid response and rejects an invalid required_action', () => {
    expect(heartbeatResponseSchema.safeParse(response()).success).toBe(true);
    expect(
      heartbeatResponseSchema.safeParse(
        response({ required_action: 're_enroll' }),
      ).success,
    ).toBe(true);
    expect(
      heartbeatResponseSchema.safeParse(response({ required_action: 'reboot' }))
        .success,
    ).toBe(false);
  });

  // AC2
  it('rejects any interval outside its floor or ceiling', () => {
    const bounds: Record<string, [number, number]> = {
      cpu_mem: [1, 30],
      slow: [2, 60],
      device: [10, 300],
      batch: [2, 60],
      heartbeat: [5, 15],
      top_process: [5, 60],
      inventory: [10, 300],
    };
    for (const [key, [min, max]] of Object.entries(bounds)) {
      expect(
        agentConfigSchema.safeParse(config({ [key]: min })).success,
        `${key} floor`,
      ).toBe(true);
      expect(
        agentConfigSchema.safeParse(config({ [key]: max })).success,
        `${key} ceiling`,
      ).toBe(true);
      expect(
        agentConfigSchema.safeParse(config({ [key]: min - 1 })).success,
        `${key} below`,
      ).toBe(false);
      expect(
        agentConfigSchema.safeParse(config({ [key]: max + 1 })).success,
        `${key} above`,
      ).toBe(false);
    }
    expect(agentConfigSchema.safeParse({ ...config(), top_n: 4 }).success).toBe(
      false,
    );
    expect(
      agentConfigSchema.safeParse({ ...config(), top_n: 51 }).success,
    ).toBe(false);
    expect(
      agentConfigSchema.safeParse({ ...config(), top_n: 50 }).success,
    ).toBe(true);
    expect(
      agentConfigSchema.safeParse({
        ...config(),
        queue: { max_bytes: 0, max_age_hours: 24 },
      }).success,
    ).toBe(false);
    expect(
      agentConfigSchema.safeParse({
        ...config(),
        network_interface_override: '',
      }).success,
    ).toBe(false);
    expect(
      agentConfigSchema.safeParse({
        ...config(),
        network_interface_override: 'eth0',
      }).success,
    ).toBe(true);
  });

  it('does not let a missing config value pass', () => {
    expect(
      agentConfigSchema.safeParse({ ...config(), top_n: undefined }).success,
    ).toBe(false);
    expect(
      heartbeatResponseSchema.safeParse(
        response({ config: { intervals_s: {} } }),
      ).success,
    ).toBe(false);
  });

  // AC3
  it('may omit the config body when the version is unchanged', () => {
    expect(shouldIncludeConfig(3, 3)).toBe(false);
    expect(shouldIncludeConfig(2, 3)).toBe(true);
    expect(heartbeatResponseSchema.safeParse(response()).success).toBe(true);
    expect(
      heartbeatResponseSchema.safeParse(
        response({ config_version: 4, config: DEFAULT_AGENT_CONFIG }),
      ).success,
    ).toBe(true);
  });

  // AC4
  it('lets the agent compute clock skew from server time', () => {
    // Agent clock 5 s behind: it sends at 10:15:00 (its time), the server stamps 10:15:05 + latency/2.
    const skew = estimateClockSkewMs({
      sentAt: '2026-12-03T10:15:00.000Z',
      receivedAt: new Date('2026-12-03T10:15:00.200Z'),
      serverTime: '2026-12-03T10:15:05.100Z',
    });
    expect(skew).toBe(5000);
    expect(
      estimateClockSkewMs({
        sentAt: 'bad',
        receivedAt: new Date(AT),
        serverTime: AT,
      }),
    ).toBeNull();
    expect(
      estimateClockSkewMs({
        sentAt: AT,
        receivedAt: new Date('nope'),
        serverTime: AT,
      }),
    ).toBeNull();
  });

  // AC5
  it('answers a revoked agent with the E3-8 revoked outcome, non-retryable', () => {
    const revoked = HEARTBEAT_FAILURE_OUTCOMES.find(
      (o) => o.code === 'credential_revoked',
    );
    expect(revoked).toMatchObject({ status: 401, retryable: false });
    expect(
      HEARTBEAT_FAILURE_OUTCOMES.find((o) => o.code === 'ip_already_claimed'),
    ).toMatchObject({ status: 409, audited: true });
  });

  // AC6
  it('has the approved default intervals: 2, 5, 5, 15, 5 and 30 seconds', () => {
    const d = DEFAULT_AGENT_CONFIG.intervals_s;
    expect([
      d.cpu_mem,
      d.slow,
      d.batch,
      d.heartbeat,
      d.top_process,
      d.inventory,
    ]).toEqual([2, 5, 5, 15, 5, 30]);
    // The per-device interval (approved 2026-12-01) and top_n are also fixed.
    expect(d.device).toBe(30);
    expect(DEFAULT_AGENT_CONFIG.top_n).toBe(20);
    expect(agentConfigSchema.safeParse(DEFAULT_AGENT_CONFIG).success).toBe(
      true,
    );
  });

  it('shares the config shape with the enroll response', () => {
    expect(
      enrollResponseSchema.safeParse({
        agent_id: '0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b11',
        credential: 'c',
        machine_ip: '10.0.0.11',
        server_time: AT,
        config_version: 1,
        config: DEFAULT_AGENT_CONFIG,
      }).success,
    ).toBe(true);
    expect(
      enrollResponseSchema.safeParse({
        agent_id: '0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b11',
        credential: 'c',
        machine_ip: '10.0.0.11',
        server_time: AT,
        config_version: 1,
        config: {},
      }).success,
    ).toBe(false);
  });
});

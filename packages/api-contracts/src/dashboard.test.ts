import { describe, expect, it } from 'vitest';
import {
  ALL_CONTRACTS,
  acknowledgeAlertContract,
  alertPathParamsSchema,
  alertRulePatchSchema,
  alertsQuerySchema,
  configOverridesSchema,
  detectGaps,
  inventoryQuerySchema,
  isRoleAllowed,
  latestMetricsSchema,
  machineListQuerySchema,
  machinePathParamsSchema,
  metricsHistoryQuerySchema,
  metricsHistorySchema,
  mockAlertRules,
  mockAlerts,
  mockInventory,
  mockLatestMetrics,
  mockMachineConfig,
  mockMachineDetail,
  mockMachineList,
  mockMe,
  mockMetricsHistory,
  mockRecommendations,
  mockTopProcesses,
  recommendationSchema,
  recommendationsQuerySchema,
  roleMatrix,
  updateDefaultConfigContract,
} from './index.js';

const AT = '2026-12-03T10:15:00.000Z';

describe('E3-10 AC1: machine-scoped routes use the IP path parameter', () => {
  const machineRoutes = ALL_CONTRACTS.filter((c) =>
    c.path.includes('/machines/'),
  );

  it('has machine-scoped routes and each uses exactly {ip}', () => {
    expect(machineRoutes.map((c) => c.id).sort()).toEqual(
      [
        'D11',
        'D2',
        'D3',
        'D4',
        'D5',
        'D6',
        'D8',
        'D9',
        'M5',
        'M6',
        'M7',
        'S1',
        'S2',
      ].sort(),
    );
    for (const contract of machineRoutes) {
      expect(contract.path, contract.id).toMatch(
        /^\/api\/v1\/machines\/\{ip\}(\/|$)/,
      );
      expect(contract.path, contract.id).not.toMatch(/machine_id|uuid/i);
    }
  });

  it('validates {ip} with the shared IP rules (E3-3) and decodes IPv6-style encoding', () => {
    expect(machinePathParamsSchema.parse({ ip: '192.0.2.10' }).ip).toBe(
      '192.0.2.10',
    );
    for (const bad of [
      '127.0.0.1',
      '10.0.0.011',
      'abc',
      '1.2.3',
      '10.0.0.0%2F24',
    ]) {
      expect(machinePathParamsSchema.safeParse({ ip: bad }).success, bad).toBe(
        false,
      );
    }
    // A UUID is never a machine key.
    expect(
      machinePathParamsSchema.safeParse({
        ip: '0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b11',
      }).success,
    ).toBe(false);
    expect(
      alertPathParamsSchema.parse({ ip: '192.0.2.10', alert_id: '7' }),
    ).toEqual({
      ip: '192.0.2.10',
      alert_id: 7,
    });
    expect(
      alertPathParamsSchema.safeParse({ ip: '192.0.2.10', alert_id: '0' })
        .success,
    ).toBe(false);
  });

  it('contains no machine_id or agent_id in any dashboard model', () => {
    for (const model of [
      mockMachineList,
      mockMachineDetail,
      mockLatestMetrics,
      mockAlerts,
    ]) {
      const text = JSON.stringify(model);
      expect(text).not.toContain('machine_id');
      expect(text).not.toContain('agent_id');
    }
  });
});

describe('E3-10 AC2: history gaps are omitted, never 0', () => {
  it('accepts a history with a gap and finds it from the bucket spacing', () => {
    expect(metricsHistorySchema.safeParse(mockMetricsHistory).success).toBe(
      true,
    );
    expect(
      detectGaps(mockMetricsHistory.points, mockMetricsHistory.bucket_seconds),
    ).toEqual([
      { after: '2026-12-03T10:05:00.000Z', before: '2026-12-03T10:15:00.000Z' },
    ]);
    expect(mockMetricsHistory.points).toHaveLength(3); // no filler bucket at 10:10
    expect(detectGaps([{ t: AT }], 300)).toEqual([]);
  });

  it('requires points in ascending order', () => {
    const reversed = {
      ...mockMetricsHistory,
      points: [...mockMetricsHistory.points].reverse(),
    };
    expect(metricsHistorySchema.safeParse(reversed).success).toBe(false);
  });

  it('keeps unreported values null rather than 0', () => {
    const history = metricsHistorySchema.parse({
      ...mockMetricsHistory,
      points: [{ t: AT, gpu_util_pct: { avg: null, min: null, max: null } }],
    });
    expect(history.points[0]?.gpu_util_pct?.avg).toBeNull();
  });

  it('takes a preset range or an explicit window and a groups list', () => {
    expect(metricsHistoryQuerySchema.parse({ range: '1h' }).groups).toEqual([
      'cpu',
      'memory',
      'gpu',
      'disk',
      'network',
    ]);
    expect(
      metricsHistoryQuerySchema.parse({
        range: '15m',
        groups: 'cpu,memory,cpu',
      }).groups,
    ).toEqual(['cpu', 'memory']);
    expect(
      metricsHistoryQuerySchema.safeParse({
        range: '15m',
        groups: 'cpu,disk_io',
      }).success,
    ).toBe(false);
    expect(metricsHistoryQuerySchema.safeParse({ range: '2h' }).success).toBe(
      false,
    );
    expect(metricsHistoryQuerySchema.safeParse({}).success).toBe(false);
  });
});

describe('E3-10 AC3: unavailable metrics are null with available: false', () => {
  it('accepts an unavailable group only with null values', () => {
    expect(latestMetricsSchema.safeParse(mockLatestMetrics).success).toBe(true);
    expect(mockLatestMetrics.gpu.available).toBe(false);
    expect(mockLatestMetrics.gpu.util_pct).toBeNull();
  });

  it('rejects an unavailable group that carries a value (for example 0)', () => {
    const bad = {
      ...mockLatestMetrics,
      gpu: { ...mockLatestMetrics.gpu, util_pct: 0 },
    };
    const result = latestMetricsSchema.safeParse(bad);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(['gpu', 'util_pct']);
    }
    const volumes = {
      ...mockLatestMetrics,
      disk: { ...mockLatestMetrics.disk, available: false },
    };
    expect(latestMetricsSchema.safeParse(volumes).success).toBe(false);
  });

  it('allows a single null value inside an available group', () => {
    const partial = {
      ...mockLatestMetrics,
      cpu: { ...mockLatestMetrics.cpu, load_avg_1: null },
    };
    expect(latestMetricsSchema.safeParse(partial).success).toBe(true);
  });
});

describe('E3-10 AC4: acknowledge is the only state-changing alert action', () => {
  it('has exactly one non-GET route for alerts and none for recommendations', () => {
    const alertWrites = ALL_CONTRACTS.filter(
      (c) => /\/alerts(\/|$)/.test(c.path) && c.method !== 'GET',
    );
    expect(alertWrites.map((c) => c.id)).toEqual(['D9']);
    expect(acknowledgeAlertContract.path).toMatch(
      /\/alerts\/\{alert_id\}\/acknowledge$/,
    );
    expect(
      ALL_CONTRACTS.filter(
        (c) => c.path.includes('recommendations') && c.method !== 'GET',
      ),
    ).toEqual([]);
    for (const word of ['mute', 'escalate', 'snooze', 'silence']) {
      expect(ALL_CONTRACTS.filter((c) => c.path.includes(word))).toEqual([]);
    }
  });

  it('models alerts and recommendations with their evidence', () => {
    expect(mockAlerts.items[0]?.evidence).toEqual({
      cpu_pct: 97.1,
      window_seconds: 300,
    });
    expect(
      recommendationSchema.safeParse({
        ...mockRecommendations.items[0],
        evidence: {},
      }).success,
    ).toBe(false);
    expect(alertsQuerySchema.parse({ status: 'active' }).status).toBe('active');
    expect(alertsQuerySchema.safeParse({ status: 'muted' }).success).toBe(
      false,
    );
    expect(
      recommendationsQuerySchema.parse({ resolved: 'false' }).resolved,
    ).toBe(false);
  });
});

describe('E3-10 AC5: the contract states which role may call which endpoint', () => {
  const ids = (role: 'viewer' | 'admin') => roleMatrix()[role];

  it('lets the viewer read monitoring data but not acknowledge, configure or administer', () => {
    const viewer = ids('viewer');
    for (const id of [
      'H1',
      'D1',
      'D2',
      'D3',
      'D4',
      'D5',
      'D6',
      'D7',
      'D8',
      'D10',
      'D11',
      'D12',
      'D13',
    ]) {
      expect(viewer, id).toContain(id);
    }
    for (const id of [
      'D9',
      'S1',
      'S2',
      'S3',
      'S4',
      'S5',
      'M1',
      'M2',
      'M3',
      'M4',
      'M5',
      'M6',
      'M7',
      'M8',
    ]) {
      expect(viewer, id).not.toContain(id);
    }
  });

  it('lets the admin call every dashboard endpoint', () => {
    const admin = ids('admin');
    for (const id of [
      'D1',
      'D9',
      'D13',
      'S1',
      'S2',
      'S3',
      'S4',
      'S5',
      'M1',
      'M2',
      'M3',
      'M4',
      'M5',
      'M6',
    ]) {
      expect(admin, id).toContain(id);
    }
  });

  it('never lets a dashboard role call an agent endpoint', () => {
    for (const id of ['A1', 'A2', 'A3', 'A4', 'A5']) {
      expect(ids('viewer')).not.toContain(id);
      expect(ids('admin')).not.toContain(id);
    }
    const agent = ALL_CONTRACTS.filter(
      (c) => c.auth === 'agent' || c.auth === 'enrollment_token',
    );
    expect(agent.every((c) => !isRoleAllowed('admin', c))).toBe(true);
  });

  it('lists every release-1 endpoint once', () => {
    const all = ALL_CONTRACTS.map((c) => c.id);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(33);
  });
});

describe('settings and list models', () => {
  it('bounds config overrides by the heartbeat floors and ceilings and treats omitted as null', () => {
    expect(configOverridesSchema.safeParse({}).success).toBe(true);
    expect(configOverridesSchema.safeParse({ top_n: 51 }).success).toBe(false);
    expect(
      configOverridesSchema.safeParse({ intervals_s: { heartbeat: 16 } })
        .success,
    ).toBe(false);
    expect(
      configOverridesSchema.safeParse({ intervals_s: { heartbeat: null } })
        .success,
    ).toBe(true);
    expect(mockMachineConfig.effective.top_n).toBe(30);
    expect(updateDefaultConfigContract.roles).toEqual(['admin']);
  });

  it('validates alert-rule patches: one field at least, warning below critical, no key change', () => {
    expect(alertRulePatchSchema.safeParse({}).success).toBe(false);
    expect(alertRulePatchSchema.safeParse({ enabled: false }).success).toBe(
      true,
    );
    expect(
      alertRulePatchSchema.safeParse({
        warning_threshold: 90,
        critical_threshold: 90,
      }).success,
    ).toBe(false);
    expect(alertRulePatchSchema.safeParse({ rule_key: 'x' }).success).toBe(
      false,
    );
    expect(alertRulePatchSchema.safeParse({ metric: 'x' }).success).toBe(false);
  });

  it('validates list queries and rejects an oversized page', () => {
    expect(machineListQuerySchema.parse({}).sort).toBe('ip');
    expect(machineListQuerySchema.safeParse({ limit: 201 }).success).toBe(
      false,
    );
    expect(machineListQuerySchema.safeParse({ sort: 'cpu' }).success).toBe(
      false,
    );
    expect(inventoryQuerySchema.parse({}).order).toBe('desc');
    expect(
      machineListQuerySchema.safeParse({ q: 'x'.repeat(65) }).success,
    ).toBe(false);
  });

  it('ships mock data for every model, valid by construction', () => {
    for (const mock of [
      mockTopProcesses,
      mockInventory,
      mockAlertRules,
      mockMe,
    ]) {
      expect(mock).toBeTruthy();
    }
    expect(mockMe.role).toBe('viewer');
  });
});

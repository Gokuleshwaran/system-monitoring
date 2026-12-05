import { describe, expect, it } from 'vitest';
import type { Queryable, Value } from '../db/database.js';
import { AlertRepository } from './alerts.js';

function fake(batches: unknown[][]) {
  const calls: Array<{ text: string; values: readonly Value[] }> = [];
  let n = 0;
  const db: Queryable = {
    async query<T>(text: string, values: readonly Value[] = []) {
      calls.push({ text, values });
      return (batches[n++] ?? []) as T[];
    },
  };
  return { repo: new AlertRepository(db), calls };
}

const T = new Date('2026-12-05T10:00:00.000Z');
const ALERT_ROW = {
  id: 7,
  machine_ip: '10.0.0.11',
  rule_key: 'cpu_high',
  severity: 'warning',
  status: 'acknowledged',
  opened_at: T,
  acknowledged_at: T,
  acknowledged_by: '00000000-0000-4000-8000-000000000001',
  acknowledged_by_name: 'Ada',
  cleared_at: null,
  evidence: { cpu_pct: 91 },
  opened_key: '2026-12-05T10:00:00.000000Z',
};
const LIST = {
  machineIp: null,
  status: null,
  severity: null,
  ruleKey: null,
  after: null,
  limit: 51,
} as const;

describe('AlertRepository.listAlerts', () => {
  it('maps a row, including who acknowledged it', async () => {
    const { repo } = fake([
      [
        ALERT_ROW,
        {
          ...ALERT_ROW,
          id: 6,
          acknowledged_by: null,
          acknowledged_by_name: null,
          status: 'open',
          acknowledged_at: null,
        },
      ],
    ]);
    const [first, second] = await repo.listAlerts(LIST);
    expect(first).toMatchObject({
      id: 7,
      machineIp: '10.0.0.11',
      acknowledgedBy: {
        userId: '00000000-0000-4000-8000-000000000001',
        displayName: 'Ada',
      },
      evidence: { cpu_pct: 91 },
    });
    expect(second?.acknowledgedBy).toBeNull();
  });

  it('sends every filter and the cursor position only as parameters', async () => {
    const evil = "x'; drop table app.alerts; --";
    const { repo, calls } = fake([[]]);
    await repo.listAlerts({
      machineIp: '10.0.0.11',
      status: 'active',
      severity: 'critical',
      ruleKey: evil,
      after: { at: '2026-12-05T10:00:00.000000Z', id: 42 },
      limit: 11,
    });
    const call = calls[0];
    expect(call?.values).toEqual([
      '10.0.0.11',
      'active',
      'critical',
      evil,
      '2026-12-05T10:00:00.000000Z',
      42,
      11,
    ]);
    expect(call?.text).not.toContain('drop table');
    expect(call?.text).toMatch(/order by a\.opened_at desc, a\.id desc/);
  });

  it('treats "active" as open and acknowledged together, not as a literal status', async () => {
    const { repo, calls } = fake([[]]);
    await repo.listAlerts({ ...LIST, status: 'active' });
    expect(calls[0]?.text).toContain("a.status <> 'cleared'");
  });

  it('only reads and never touches credential or agent columns', async () => {
    const { repo, calls } = fake([[], []]);
    await repo.listAlerts(LIST);
    await repo.findAlert('10.0.0.11', 1);
    for (const call of calls) {
      expect(call.text).toMatch(/^\s*select/i);
      expect(call.text).not.toMatch(
        /insert|update|delete|credential|agent_id/i,
      );
    }
  });
});

describe('AlertRepository.acknowledge', () => {
  const INPUT = {
    ip: '10.0.0.11',
    alertId: 7,
    actor: '00000000-0000-4000-8000-000000000001',
    requestId: 'req-1',
  };

  it.each([
    ['ok', 'ok'],
    ['already_cleared', 'already_cleared'],
    ['not_found', 'not_found'],
    ['anything else', 'not_found'],
  ])('maps the function outcome %s to %s', async (outcome, expected) => {
    const { repo, calls } = fake([[{ result: { outcome } }]]);
    expect(await repo.acknowledge(INPUT)).toBe(expected);
    expect(calls[0]?.text).toContain('app.acknowledge_alert(');
    expect(calls[0]?.values).toEqual(['10.0.0.11', 7, INPUT.actor, 'req-1']);
  });

  it('treats a missing answer as not found, never as success', async () => {
    const { repo } = fake([[]]);
    expect(await repo.acknowledge(INPUT)).toBe('not_found');
  });
});

describe('AlertRepository recommendations, rules and machines', () => {
  it('maps recommendations and passes the resolved filter as a boolean', async () => {
    const { repo, calls } = fake([
      [
        {
          id: 3,
          machine_ip: '10.0.0.11',
          alert_id: null,
          rule_key: 'cpu_high',
          title: 'Check the busiest process',
          detail: null,
          evidence: { cpu_pct: 91 },
          created_at: T,
          resolved_at: null,
          created_key: '2026-12-05T10:00:00.000000Z',
        },
      ],
    ]);
    const [rec] = await repo.listRecommendations({
      machineIp: null,
      alertId: 9,
      resolved: false,
      after: null,
      limit: 51,
    });
    expect(rec).toMatchObject({
      id: 3,
      alertId: null,
      detail: null,
      resolvedAt: null,
    });
    expect(calls[0]?.values).toEqual([null, 9, false, null, null, 51]);
  });

  it('maps alert rules and keeps a missing threshold null', async () => {
    const { repo } = fake([
      [
        {
          rule_key: 'gpu_high',
          metric: 'gpu_util_pct',
          warning_threshold: 90,
          critical_threshold: null,
          window_seconds: 300,
          clear_points: 5,
          cooldown_seconds: 900,
          enabled: true,
        },
      ],
    ]);
    const [rule] = await repo.listRules();
    expect(rule).toEqual({
      ruleKey: 'gpu_high',
      metric: 'gpu_util_pct',
      warningThreshold: 90,
      criticalThreshold: null,
      windowSeconds: 300,
      clearPoints: 5,
      cooldownSeconds: 900,
      enabled: true,
    });
  });

  it('answers whether a machine exists', async () => {
    expect(await fake([[{ one: 1 }]]).repo.machineExists('10.0.0.11')).toBe(
      true,
    );
    expect(await fake([[]]).repo.machineExists('10.9.9.9')).toBe(false);
  });
});

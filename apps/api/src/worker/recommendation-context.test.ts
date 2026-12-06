import { describe, expect, it } from 'vitest';
import type { Queryable } from '../db/database.js';
import type { Action } from './lifecycle.js';
import { attachRecommendations } from './recommendation-context.js';

function fake(handlers: Record<string, unknown[]>) {
  const calls: { text: string; values: readonly unknown[] }[] = [];
  const db = {
    async query(text: string, values: readonly unknown[] = []) {
      calls.push({ text, values });
      for (const [needle, rows] of Object.entries(handlers))
        if (text.includes(needle)) return rows;
      return [];
    },
  } as unknown as Queryable;
  return { db, calls };
}

const open = (rule: string, subject = '', ip = '10.0.0.5'): Action => ({
  kind: 'open',
  machine_ip: ip,
  rule_key: rule,
  subject,
  severity: 'warning',
  rule_version: 1,
  evidence: { metric: rule, avg: 91, min: 88, max: 95, window_seconds: 300 },
});

describe('attachRecommendations', () => {
  it('reads nothing when no action opens or escalates', async () => {
    const { db, calls } = fake({});
    const clear: Action = {
      kind: 'clear',
      alert_id: 1,
      expected_severity: 'warning',
      cooldown_seconds: 900,
      evidence: { a: 1 },
    };
    expect(await attachRecommendations(db, [clear])).toEqual([clear]);
    expect(calls).toEqual([]);
  });
  it('attaches the nearest process snapshot to a CPU alert', async () => {
    const { db } = fake({
      'from app.process_top_snapshots': [
        {
          ip: '10.0.0.5',
          at_ms: '1000',
          name: 'old',
          cpu_pct: 1,
          mem_bytes: 1,
          cpu_rank: 1,
          mem_rank: 1,
        },
        {
          ip: '10.0.0.5',
          at_ms: '2000',
          name: 'build',
          cpu_pct: 70,
          mem_bytes: 5,
          cpu_rank: 1,
          mem_rank: null,
        },
        {
          ip: '10.0.0.5',
          at_ms: '2000',
          name: 'chrome',
          cpu_pct: 10,
          mem_bytes: 9,
          cpu_rank: 2,
          mem_rank: 1,
        },
      ],
    });
    const [a] = await attachRecommendations(db, [open('cpu_high')]);
    const rec = (
      a as {
        recommendation?: { detail: string; evidence: Record<string, unknown> };
      }
    ).recommendation;
    expect(rec?.detail).toContain('- build: 70.0%');
    expect(rec?.detail).not.toContain('old');
    expect(rec?.evidence['process_data']).toBe('available');
  });
  it('says not available when there is no snapshot', async () => {
    const { db } = fake({});
    const [a] = await attachRecommendations(db, [open('cpu_high')]);
    expect(
      (a as { recommendation?: { detail: string } }).recommendation?.detail,
    ).toContain('not available');
  });
  it('builds a disk recommendation with a time to full from the volume query', async () => {
    const day = 86_400;
    const { db } = fake({
      'from app.metric_device_samples': [
        {
          ip: '10.0.0.5',
          device: 'C:',
          used: 90e9,
          total: 100e9,
          slope: 10e9 / day,
          oldest_age_s: 2 * day,
        },
      ],
    });
    const [a] = await attachRecommendations(db, [open('disk_high', 'C:')]);
    const rec = (a as { recommendation?: { detail: string } }).recommendation;
    expect(rec?.detail).toContain('Estimate:');
    expect(rec?.detail).toContain('about 24 hours');
  });
  it('gives no estimate with less than 24 hours of data', async () => {
    const { db } = fake({
      'from app.metric_device_samples': [
        {
          ip: '10.0.0.5',
          device: 'C:',
          used: 9e10,
          total: 1e11,
          slope: 1,
          oldest_age_s: 3600,
        },
      ],
    });
    const [a] = await attachRecommendations(db, [open('disk_high', 'C:')]);
    expect(
      (a as { recommendation?: { detail: string } }).recommendation?.detail,
    ).toContain('not enough data');
  });
  it('attaches nothing for a rule without a template and keeps the action', async () => {
    const { db } = fake({});
    const [a] = await attachRecommendations(db, [open('mystery')]);
    expect(a).not.toHaveProperty('recommendation');
  });
  it('escalations get a recommendation for the new severity', async () => {
    const { db } = fake({});
    const esc: Action = {
      kind: 'escalate',
      alert_id: 4,
      machine_ip: '10.0.0.5',
      rule_key: 'cpu_high',
      subject: '',
      expected_severity: 'warning',
      to_severity: 'critical',
      evidence: { metric: 'cpu_pct', avg: 98 },
    };
    const [a] = await attachRecommendations(db, [esc]);
    expect(
      (a as { recommendation?: { evidence: Record<string, unknown> } })
        .recommendation?.evidence['severity'],
    ).toBe('critical');
  });
  it('a de-escalation gets no new recommendation', async () => {
    const { db, calls } = fake({});
    const de: Action = {
      kind: 'deescalate',
      alert_id: 4,
      machine_ip: '10.0.0.5',
      rule_key: 'cpu_high',
      subject: '',
      expected_severity: 'critical',
      to_severity: 'warning',
      evidence: { a: 1 },
    };
    expect(await attachRecommendations(db, [de])).toEqual([de]);
    expect(calls).toEqual([]);
  });
  it('sends every value as a parameter and only reads', async () => {
    const { db, calls } = fake({});
    await attachRecommendations(db, [
      open('cpu_high'),
      open('disk_high', "C:'; drop table app.alerts;--"),
      open('offline'),
    ]);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.text.trim().toLowerCase()).toMatch(/^select/);
      expect(c.text).not.toContain('drop table');
    }
  });
  it('builds an offline recommendation from the last contact', async () => {
    const { db } = fake({
      'from app.machines m': [
        {
          ip: '10.0.0.5',
          heartbeat_ms: Date.parse('2026-12-06T10:00:00Z'),
          depth: 7,
          oldest_ms: null,
        },
      ],
    });
    const action: Action = {
      ...(open('offline') as Extract<Action, { kind: 'open' }>),
      severity: 'critical',
      evidence: { metric: 'heartbeat_age_s', heartbeat_age_seconds: 100 },
    };
    const [a] = await attachRecommendations(db, [action]);
    expect(
      (a as { recommendation?: { detail: string } }).recommendation?.detail,
    ).toContain('7 batches waiting');
  });
});

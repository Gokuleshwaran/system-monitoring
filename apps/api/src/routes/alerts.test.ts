// Unit test of D7 to D12 over real HTTP with a fake repository (no database). The guard is a stand-in that also
// sets the signed-in user; who may call what is covered by the role matrix and the real guards elsewhere.
import {
  alertRulesResponseSchema,
  alertSchema,
  alertsResponseSchema,
  recommendationsResponseSchema,
} from '@smd/api-contracts';
import type {
  NextFunction,
  Request,
  Response as ExpressResponse,
} from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AcknowledgeOutcome,
  AlertListQuery,
  AlertRecord,
  AlertRepository,
  RecommendationListQuery,
  RecommendationRecord,
} from '../repositories/alerts.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { alertRoutes } from './alerts.js';

let test: TestApp | undefined;
afterEach(async () => {
  await test?.close();
  test = undefined;
});

const USER = '00000000-0000-4000-8000-000000000001';
const guard = (req: Request, _res: ExpressResponse, next: NextFunction) => {
  req.user = { userId: USER, role: 'admin', displayName: 'Ada' } as never;
  next();
};
const T = new Date('2026-12-05T10:00:00.000Z');

const alert = (id: number, over: Partial<AlertRecord> = {}): AlertRecord => ({
  id,
  machineIp: '10.0.0.11',
  ruleKey: 'cpu_high',
  severity: 'warning',
  status: 'open',
  openedAt: T,
  acknowledgedAt: null,
  acknowledgedBy: null,
  clearedAt: null,
  evidence: { cpu_pct: 91 },
  openedKey: `2026-12-05T10:00:00.${String(id).padStart(6, '0')}Z`,
  ...over,
});
const recommendation = (id: number): RecommendationRecord => ({
  id,
  machineIp: '10.0.0.11',
  alertId: null,
  ruleKey: 'cpu_high',
  title: 'Check the busiest process',
  detail: null,
  evidence: { cpu_pct: 91 },
  createdAt: T,
  resolvedAt: null,
  createdKey: `2026-12-05T10:00:00.${String(id).padStart(6, '0')}Z`,
});

interface Fakes {
  machines?: readonly string[];
  alerts?: (q: AlertListQuery) => AlertRecord[];
  outcome?: AcknowledgeOutcome;
  found?: AlertRecord | null;
  recs?: (q: RecommendationListQuery) => RecommendationRecord[];
}

async function start(fakes: Fakes = {}) {
  const calls = {
    list: [] as AlertListQuery[],
    recs: [] as RecommendationListQuery[],
    ack: [] as Array<{
      ip: string;
      alertId: number;
      actor: string;
      requestId: string;
    }>,
  };
  const machines = fakes.machines ?? ['10.0.0.11'];
  const repo = {
    async machineExists(ip: string) {
      return machines.includes(ip);
    },
    async listAlerts(q: AlertListQuery) {
      calls.list.push(q);
      return fakes.alerts?.(q) ?? [];
    },
    async findAlert() {
      return fakes.found === undefined ? alert(7) : fakes.found;
    },
    async acknowledge(input: (typeof calls.ack)[number]) {
      calls.ack.push(input);
      return fakes.outcome ?? 'ok';
    },
    async listRecommendations(q: RecommendationListQuery) {
      calls.recs.push(q);
      return fakes.recs?.(q) ?? [];
    },
    async listRules() {
      return [
        {
          ruleKey: 'gpu_high',
          metric: 'gpu_util_pct',
          warningThreshold: 90,
          criticalThreshold: null,
          windowSeconds: 300,
          clearPoints: 5,
          cooldownSeconds: 900,
          enabled: true,
        },
      ];
    },
  } as unknown as AlertRepository;
  test = await startTestApp({
    routes: alertRoutes({ alerts: repo }),
    guards: { viewer: guard, admin: guard },
  });
  return calls;
}

const get = (path: string) => fetch(`${test!.url}/api/v1/${path}`);
const post = (path: string) =>
  fetch(`${test!.url}/api/v1/${path}`, { method: 'POST' });
const text = async (response: Response) =>
  JSON.stringify(await response.json());

describe('guards', () => {
  it('registers acknowledge behind the admin guard and every read behind the viewer guard', async () => {
    await start();
    const guards = new Map(
      test!.routes.map((route) => [`${route.id}`, route.guard]),
    );
    expect(guards.get('D9')).toBe('admin');
    for (const id of ['D7', 'D8', 'D10', 'D11', 'D12']) {
      expect(guards.get(id), id).toBe('viewer');
    }
    expect(guards.get('S5')).toBe('admin');
    expect(test!.routes).toHaveLength(7);
  });
});

describe('D7 and D8 alerts', () => {
  it('lists alerts newest first with the contract shape, one page with a cursor', async () => {
    const calls = await start({
      alerts: (q) =>
        Array.from({ length: Math.min(q.limit, 30) }, (_, i) => alert(30 - i)),
    });
    const response = await get('alerts?limit=10');
    expect(response.status).toBe(200);
    const body = alertsResponseSchema.parse(await response.json());
    expect(body.items).toHaveLength(10);
    expect(body.next_cursor).not.toBeNull();
    expect(calls.list[0]).toMatchObject({ limit: 11, machineIp: null });
  });

  it('follows the cursor to the next page and ends with a null cursor', async () => {
    const calls = await start({
      // Three alerts (ids 3, 2, 1), newest first; like the database, only those after the cursor are returned.
      alerts: (q) =>
        [3, 2, 1]
          .filter((id) => q.after === null || id < q.after.id)
          .slice(0, q.limit)
          .map((id) => alert(id)),
    });
    const first = alertsResponseSchema.parse(
      await (await get('alerts?limit=2')).json(),
    );
    expect(first.items.map((a) => a.id)).toEqual([3, 2]);
    expect(first.next_cursor).not.toBeNull();
    const second = alertsResponseSchema.parse(
      await (await get(`alerts?limit=2&cursor=${first.next_cursor}`)).json(),
    );
    expect(calls.list[1]?.after).toEqual({
      at: '2026-12-05T10:00:00.000002Z',
      id: 2,
    });
    expect(second.items.map((a) => a.id)).toEqual([1]);
    expect(second.next_cursor).toBeNull();
  });

  it('passes every filter on, including status=active and the machine filter of D7', async () => {
    const calls = await start();
    await get(
      'alerts?status=active&severity=critical&rule_key=cpu_high&machine_ip=10.0.0.11',
    );
    expect(calls.list[0]).toMatchObject({
      status: 'active',
      severity: 'critical',
      ruleKey: 'cpu_high',
      machineIp: '10.0.0.11',
    });
  });

  it('scopes D8 to the machine in the path and answers 404 for an unknown machine', async () => {
    const calls = await start();
    expect((await get('machines/10.0.0.11/alerts')).status).toBe(200);
    expect(calls.list[0]?.machineIp).toBe('10.0.0.11');
    const unknown = await get('machines/10.9.9.9/alerts');
    expect(unknown.status).toBe(404);
    expect(await text(unknown)).toContain('machine_not_found');
    expect(calls.list).toHaveLength(1);
  });

  it('shows who acknowledged an alert', async () => {
    await start({
      alerts: () => [
        alert(1, {
          status: 'acknowledged',
          acknowledgedAt: T,
          acknowledgedBy: { userId: USER, displayName: 'Ada' },
        }),
      ],
    });
    const body = alertsResponseSchema.parse(await (await get('alerts')).json());
    expect(body.items[0]?.acknowledged_by).toEqual({
      user_id: USER,
      display_name: 'Ada',
    });
  });

  it.each([
    'status=muted',
    'severity=fatal',
    'machine_ip=10.0.0.0/24',
    'limit=0',
    'cursor=forged',
    'x=1',
  ])('answers 400 for the invalid query %s', async (query) => {
    const calls = await start();
    const response = await get(`alerts?${query}`);
    expect(response.status).toBe(400);
    expect(calls.list).toEqual([]);
  });
});

describe('D9 acknowledge', () => {
  it('acknowledges and returns the alert, passing the signed-in admin and the request id', async () => {
    const calls = await start({
      found: alert(7, {
        status: 'acknowledged',
        acknowledgedAt: T,
        acknowledgedBy: { userId: USER, displayName: 'Ada' },
      }),
    });
    const response = await post('machines/10.0.0.11/alerts/7/acknowledge');
    expect(response.status).toBe(200);
    const body = alertSchema.parse(await response.json());
    expect(body.status).toBe('acknowledged');
    expect(calls.ack).toHaveLength(1);
    expect(calls.ack[0]).toMatchObject({
      ip: '10.0.0.11',
      alertId: 7,
      actor: USER,
    });
    expect(calls.ack[0]?.requestId).toBe(response.headers.get('x-request-id'));
  });

  it('answers 409 alert_already_cleared for a cleared alert', async () => {
    await start({ outcome: 'already_cleared' });
    const response = await post('machines/10.0.0.11/alerts/7/acknowledge');
    expect(response.status).toBe(409);
    expect(await text(response)).toContain('alert_already_cleared');
  });

  it('answers 404 alert_not_found for an unknown id, machine_not_found for an unknown machine', async () => {
    await start({ outcome: 'not_found' });
    const unknownAlert = await post('machines/10.0.0.11/alerts/99/acknowledge');
    expect(unknownAlert.status).toBe(404);
    expect(await text(unknownAlert)).toContain('alert_not_found');
    const unknownMachine = await post(
      'machines/10.9.9.9/alerts/99/acknowledge',
    );
    expect(unknownMachine.status).toBe(404);
    expect(await text(unknownMachine)).toContain('machine_not_found');
  });

  it('answers 401 when there is no signed-in user, without calling the repository', async () => {
    const calls: unknown[] = [];
    const repo = {
      async acknowledge(input: unknown) {
        calls.push(input);
        return 'ok';
      },
    } as unknown as AlertRepository;
    test = await startTestApp({
      routes: alertRoutes({ alerts: repo }),
      guards: {
        viewer: (_q, _s, next) => next(),
        admin: (_q, _s, next) => next(),
      },
    });
    const response = await post('machines/10.0.0.11/alerts/7/acknowledge');
    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it.each(['0', '-1', 'abc', '1.5'])(
    'answers 400 for the alert id %s without calling the repository',
    async (id) => {
      const calls = await start();
      const response = await post(
        `machines/10.0.0.11/alerts/${id}/acknowledge`,
      );
      expect(response.status).toBe(400);
      expect(calls.ack).toEqual([]);
    },
  );

  it('exposes no other alert action (mute, escalate, delete)', async () => {
    await start();
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const response = await fetch(
        `${test!.url}/api/v1/machines/10.0.0.11/alerts/7`,
        { method },
      );
      expect([404, 405]).toContain(response.status);
    }
    expect((await post('machines/10.0.0.11/alerts/7/mute')).status).toBe(404);
    expect((await post('machines/10.0.0.11/alerts/7/escalate')).status).toBe(
      404,
    );
  });
});

describe('D10 and D11 recommendations', () => {
  it('lists recommendations with evidence and passes the filters on', async () => {
    const calls = await start({ recs: () => [recommendation(1)] });
    const response = await get(
      'recommendations?alert_id=9&resolved=false&machine_ip=10.0.0.11',
    );
    expect(response.status).toBe(200);
    const body = recommendationsResponseSchema.parse(await response.json());
    expect(body.items[0]?.evidence).toEqual({ cpu_pct: 91 });
    expect(calls.recs[0]).toMatchObject({
      alertId: 9,
      resolved: false,
      machineIp: '10.0.0.11',
    });
  });

  it('pages with a cursor and scopes D11 to a machine (404 when unknown)', async () => {
    const calls = await start({
      recs: (q) =>
        Array.from({ length: Math.min(q.limit, 3) }, (_, i) =>
          recommendation(3 - i),
        ),
    });
    const first = recommendationsResponseSchema.parse(
      await (await get('machines/10.0.0.11/recommendations?limit=2')).json(),
    );
    expect(first.next_cursor).not.toBeNull();
    expect(calls.recs[0]?.machineIp).toBe('10.0.0.11');
    const unknown = await get('machines/10.9.9.9/recommendations');
    expect(unknown.status).toBe(404);
    expect(await text(unknown)).toContain('machine_not_found');
  });

  it.each(['resolved=maybe', 'alert_id=0', 'limit=100000'])(
    'answers 400 for the invalid query %s',
    async (query) => {
      const calls = await start();
      expect((await get(`recommendations?${query}`)).status).toBe(400);
      expect(calls.recs).toEqual([]);
    },
  );
});

describe('D12 alert rules', () => {
  it('lists the rules with a null for a missing threshold', async () => {
    await start();
    const response = await get('alert-rules');
    expect(response.status).toBe(200);
    const body = alertRulesResponseSchema.parse(await response.json());
    expect(body.items[0]).toMatchObject({
      rule_key: 'gpu_high',
      warning_threshold: 90,
      critical_threshold: null,
    });
  });
});

// Unit test of D3 over real HTTP with a fake repository (no database). The guard is a stand-in: who may call is
// tested with the role matrix and the real guards elsewhere.
import { PROBLEM_CONTENT_TYPE, latestMetricsSchema } from '@smd/api-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { buildLatestMetrics } from '../repositories/latest-metrics.js';
import type {
  LatestMetricsRepository,
  LatestMetricsView,
} from '../repositories/latest-metrics.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { latestMetricsRoutes } from './latest-metrics.js';

let test: TestApp | undefined;
afterEach(async () => {
  await test?.close();
  test = undefined;
});

const pass = (_req: unknown, _res: unknown, next: () => void) => next();

async function start(view: LatestMetricsView | null) {
  const seen: string[] = [];
  const latest = {
    async latest(ip: string) {
      seen.push(ip);
      return view;
    },
  } as unknown as LatestMetricsRepository;
  test = await startTestApp({
    routes: latestMetricsRoutes({ latest }),
    guards: { viewer: pass, admin: pass },
  });
  return seen;
}

const FULL = buildLatestMetrics({
  ip: '10.0.0.11',
  ramTotalBytes: 8_000,
  gpuStatus: 'supported',
  fast: {
    sampledAt: new Date('2026-12-05T10:00:00.000Z'),
    cpuPct: 12.5,
    cpuUserPct: null,
    cpuSystemPct: null,
    loadAvg1: null,
    memUsedBytes: 4_000,
    memUsedPct: 50,
    swapUsedBytes: 0,
  },
  slow: null,
  devices: [],
});

describe('D3 latest metrics route', () => {
  it('answers 200 with a body that satisfies the contract and keeps unavailable groups null', async () => {
    await start(FULL);
    const response = await fetch(
      `${test!.url}/api/v1/machines/10.0.0.11/metrics/latest`,
    );
    expect(response.status).toBe(200);
    const body = latestMetricsSchema.parse(await response.json());
    expect(body.machine_ip).toBe('10.0.0.11');
    expect(body.cpu).toMatchObject({
      available: true,
      cpu_pct: 12.5,
      sampled_at: '2026-12-05T10:00:00.000Z',
    });
    expect(body.memory.total_bytes).toBe(8_000);
    expect(body.gpu).toEqual({
      available: false,
      sampled_at: null,
      util_pct: null,
      mem_used_bytes: null,
      temp_c: null,
      power_w: null,
    });
    expect(body.disk.volumes).toEqual([]);
    expect(body.gpus).toEqual([]);
  });

  it('passes the decoded IPv4 of the path to the repository', async () => {
    const seen = await start(FULL);
    await fetch(`${test!.url}/api/v1/machines/10.0.0.11/metrics/latest`);
    expect(seen).toEqual(['10.0.0.11']);
  });

  it('refuses an IPv6 address in release 1 (400) without touching the repository', async () => {
    const seen = await start(FULL);
    const response = await fetch(
      `${test!.url}/api/v1/machines/${encodeURIComponent('2001:db8::1')}/metrics/latest`,
    );
    expect(response.status).toBe(400);
    expect(seen).toEqual([]);
  });

  it('answers 404 machine_not_found as problem+json for an unknown machine', async () => {
    await start(null);
    const response = await fetch(
      `${test!.url}/api/v1/machines/10.9.9.9/metrics/latest`,
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain(
      PROBLEM_CONTENT_TYPE,
    );
    const body = (await response.json()) as { code?: string; type?: string };
    expect(JSON.stringify(body)).toContain('machine_not_found');
  });

  it.each(['10.0.0.0/24', '10.0.0.999', 'not-an-ip'])(
    'answers 400 for the invalid machine address %s without touching the repository',
    async (bad) => {
      const seen = await start(FULL);
      const response = await fetch(
        `${test!.url}/api/v1/machines/${encodeURIComponent(bad)}/metrics/latest`,
      );
      expect(response.status).toBe(400);
      expect(seen).toEqual([]);
    },
  );
});

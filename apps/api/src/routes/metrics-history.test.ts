// Unit test of D4 over real HTTP with a fake repository (no database). Preset windows use an injected clock;
// explicit windows are built from the real clock because the contract validates their age against it.
import { metricsHistorySchema } from '@smd/api-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  HistoryBucket,
  HistoryQuery,
  HistoryRead,
  MetricsHistoryRepository,
} from '../repositories/metrics-history.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { metricsHistoryRoutes } from './metrics-history.js';

let test: TestApp | undefined;
afterEach(async () => {
  await test?.close();
  test = undefined;
});

const pass = (_req: unknown, _res: unknown, next: () => void) => next();
const NOW = new Date('2026-12-05T10:00:00.000Z');
const none = { avg: null, min: null, max: null };

async function start(
  result: HistoryRead | ((q: HistoryQuery) => HistoryRead) = {
    kind: 'ok',
    ip: '10.0.0.11',
    buckets: [],
  },
) {
  const calls: HistoryQuery[] = [];
  const history = {
    async history(q: HistoryQuery) {
      calls.push(q);
      return typeof result === 'function' ? result(q) : result;
    },
  } as unknown as MetricsHistoryRepository;
  test = await startTestApp({
    routes: metricsHistoryRoutes({ history, now: () => NOW }),
    guards: { viewer: pass, admin: pass },
  });
  return calls;
}

const get = (query: string, ip = '10.0.0.11') =>
  fetch(`${test!.url}/api/v1/machines/${ip}/metrics/history?${query}`);
const text = async (response: Response) =>
  JSON.stringify(await response.json());
const iso = (ms: number) => new Date(ms).toISOString();

describe('D4 history route: presets', () => {
  it.each([
    ['15m', 900_000, 'raw', 5],
    ['1h', 3_600_000, 'raw', 15],
    ['6h', 21_600_000, 'raw', 60],
    ['24h', 86_400_000, 'raw', 300],
    ['7d', 604_800_000, 'rollup', 3600],
    ['30d', 2_592_000_000, 'rollup', 7200],
  ] as const)(
    'maps range=%s to the window, the source and the bucket size',
    async (range, windowMs, source, bucket) => {
      const calls = await start();
      const response = await get(`range=${range}`);
      expect(response.status).toBe(200);
      const body = metricsHistorySchema.parse(await response.json());
      expect(body.to).toBe(NOW.toISOString());
      expect(body.from).toBe(iso(NOW.getTime() - windowMs));
      expect(body.source).toBe(source);
      expect(body.bucket_seconds).toBe(bucket);
      expect(calls[0]).toMatchObject({ source, bucketSeconds: bucket });
      // never more than the point limit
      expect(windowMs / 1000 / bucket).toBeLessThanOrEqual(400);
    },
  );

  it('asks for all groups by default and only the named ones otherwise (duplicates removed)', async () => {
    const calls = await start();
    await get('range=1h');
    await get('range=1h&groups=cpu,memory,cpu');
    expect(calls[0]?.groups).toEqual([
      'cpu',
      'memory',
      'gpu',
      'disk',
      'network',
    ]);
    expect(calls[1]?.groups).toEqual(['cpu', 'memory']);
  });
});

describe('D4 history route: the response', () => {
  it('returns ascending points with only the requested fields, nulls kept and gaps left out', async () => {
    const buckets: HistoryBucket[] = [
      {
        t: new Date('2026-12-05T09:50:00.000Z'),
        cpu: { avg: 0, min: 0, max: 1 },
      },
      { t: new Date('2026-12-05T09:55:00.000Z'), cpu: none },
      {
        t: new Date('2026-12-05T09:58:00.000Z'),
        cpu: { avg: 4, min: 3, max: 5 },
      },
    ];
    await start({ kind: 'ok', ip: '10.0.0.11', buckets });
    const body = metricsHistorySchema.parse(
      await (await get('range=1h&groups=cpu')).json(),
    );
    expect(body.points.map((p) => p.t)).toEqual([
      '2026-12-05T09:50:00.000Z',
      '2026-12-05T09:55:00.000Z',
      '2026-12-05T09:58:00.000Z',
    ]);
    expect(body.points[0]?.cpu_pct).toEqual({ avg: 0, min: 0, max: 1 });
    expect(body.points[1]?.cpu_pct).toEqual(none);
    for (const point of body.points) {
      expect(point).not.toHaveProperty('mem_used_pct');
      expect(point).not.toHaveProperty('net_rx_bps');
    }
  });

  it('maps the disk and network groups to their wire fields', async () => {
    await start({
      kind: 'ok',
      ip: '10.0.0.11',
      buckets: [
        {
          t: new Date('2026-12-05T09:50:00.000Z'),
          diskUsedPctMax: 71,
          diskReadBps: 1,
          diskWriteBps: null,
          netRxBps: 3,
          netTxBps: 4,
        },
      ],
    });
    const body = metricsHistorySchema.parse(
      await (await get('range=1h&groups=disk,network')).json(),
    );
    expect(body.points[0]).toEqual({
      t: '2026-12-05T09:50:00.000Z',
      disk_used_pct_max: 71,
      disk_read_bps: 1,
      disk_write_bps: null,
      net_rx_bps: 3,
      net_tx_bps: 4,
    });
  });

  it('returns an empty list of points for a machine without data (a valid, honest answer)', async () => {
    await start();
    const body = metricsHistorySchema.parse(
      await (await get('range=15m')).json(),
    );
    expect(body.points).toEqual([]);
  });

  it('answers 404 machine_not_found for an unknown machine', async () => {
    await start({ kind: 'machine_not_found' });
    const response = await get('range=1h', '10.9.9.9');
    expect(response.status).toBe(404);
    expect(await text(response)).toContain('machine_not_found');
  });
});

describe('D4 history route: explicit windows and refusals', () => {
  it('accepts an explicit from and to and resolves them to a raw window', async () => {
    const calls = await start();
    const to = Date.now();
    const from = to - 3_600_000;
    const response = await get(`from=${iso(from)}&to=${iso(to)}`);
    expect(response.status).toBe(200);
    expect(calls[0]).toMatchObject({ source: 'raw', bucketSeconds: 15 });
    expect(calls[0]?.from.toISOString()).toBe(iso(from));
  });

  it('refuses a window of more than 30 days, an old start and a reversed window, naming the reason', async () => {
    const calls = await start();
    const now = Date.now();
    const tooLong = await get(
      `from=${iso(now - 31 * 86_400_000)}&to=${iso(now)}`,
    );
    expect(tooLong.status).toBe(400);
    expect(await text(tooLong)).toContain('window_too_large');
    const tooOld = await get(
      `from=${iso(now - 40 * 86_400_000)}&to=${iso(now - 39 * 86_400_000)}`,
    );
    expect(tooOld.status).toBe(400);
    expect(await text(tooOld)).toContain('window_too_large');
    const reversed = await get(`from=${iso(now)}&to=${iso(now - 3_600_000)}`);
    expect(reversed.status).toBe(400);
    expect(await text(reversed)).toContain('time_range_invalid');
    expect(calls).toEqual([]);
  });

  it.each([
    'range=2h',
    'range=1h&from=2026-12-05T09:00:00.000Z',
    'from=2026-12-05T09:00:00.000Z',
    '',
    'range=1h&groups=cpu,power',
    'range=1h&extra=1',
  ])(
    'answers 400 for the invalid query "%s" without touching the repository',
    async (query) => {
      const calls = await start();
      const response = await get(query);
      expect(response.status).toBe(400);
      expect(calls).toEqual([]);
    },
  );
});

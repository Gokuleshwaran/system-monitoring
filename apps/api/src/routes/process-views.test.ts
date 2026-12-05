// Unit test of D5 and D6 over real HTTP with a fake repository (no database). The guard is a stand-in.
import {
  inventoryViewSchema,
  topProcessesViewSchema,
} from '@smd/api-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  InventoryQuery,
  InventoryRead,
  ProcessReadRepository,
  TopProcessesRead,
} from '../repositories/process-reads.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { processViewRoutes } from './process-views.js';

let test: TestApp | undefined;
afterEach(async () => {
  await test?.close();
  test = undefined;
});

const pass = (_req: unknown, _res: unknown, next: () => void) => next();
const NOW = new Date('2026-12-05T10:00:00.000Z');
const T = new Date('2026-12-05T09:59:00.000Z');
const KEY = '2026-12-05T09:59:00.000000Z';

interface Fakes {
  top?: TopProcessesRead;
  inventory?: (q: InventoryQuery) => InventoryRead;
}

async function start(fakes: Fakes, now: () => Date = () => NOW) {
  const topCalls: Array<[string, Date | null]> = [];
  const inventoryCalls: InventoryQuery[] = [];
  const processes = {
    async top(ip: string, at: Date | null) {
      topCalls.push([ip, at]);
      return fakes.top ?? ({ kind: 'machine_not_found' } as const);
    },
    async inventory(_ip: string, q: InventoryQuery) {
      inventoryCalls.push(q);
      return fakes.inventory?.(q) ?? ({ kind: 'machine_not_found' } as const);
    },
  } as unknown as ProcessReadRepository;
  test = await startTestApp({
    routes: processViewRoutes({ processes, now }),
    guards: { viewer: pass, admin: pass },
  });
  return { topCalls, inventoryCalls };
}

const url = (path: string) => `${test!.url}/api/v1/machines/10.0.0.11/${path}`;
const code = async (response: Response) =>
  JSON.stringify(await response.json());

const proc = (n: number) => ({
  pid: n,
  name: `p${n}`,
  cpuPct: n === 3 ? null : n,
  memBytes: n,
  startedAt: n === 2 ? null : T,
});
const page = (items: number, offset = 0): InventoryRead => ({
  kind: 'ok',
  ip: '10.0.0.11',
  capturedAt: T,
  capturedKey: KEY,
  processCount: 120,
  items: Array.from({ length: items }, (_, i) => proc(offset + i + 1)),
});

describe('D5 top processes route', () => {
  it('answers 200 with two ranked lists that satisfy the contract', async () => {
    const { topCalls } = await start({
      top: {
        kind: 'ok',
        ip: '10.0.0.11',
        sampledAt: T,
        byCpu: [{ rank: 1, pid: 3, name: 'a', cpuPct: 90, memBytes: null }],
        byMemory: [{ rank: 1, pid: 7, name: 'b', cpuPct: null, memBytes: 5 }],
      },
    });
    const response = await fetch(url('processes/top'));
    expect(response.status).toBe(200);
    const body = topProcessesViewSchema.parse(await response.json());
    expect(body.sampled_at).toBe(T.toISOString());
    expect(body.by_cpu[0]).toEqual({
      rank: 1,
      pid: 3,
      name: 'a',
      cpu_pct: 90,
      mem_bytes: null,
    });
    expect(body.by_memory[0]?.cpu_pct).toBeNull();
    expect(topCalls).toEqual([['10.0.0.11', null]]);
  });

  it('passes the "at" time to the repository as a Date', async () => {
    const { topCalls } = await start({ top: { kind: 'no_data' } });
    await fetch(url('processes/top?at=2026-12-05T08:00:00.000Z'));
    expect(topCalls[0]?.[1]?.toISOString()).toBe('2026-12-05T08:00:00.000Z');
  });

  it('answers 404 machine_not_found and 404 process_data_not_found as different problems', async () => {
    await start({ top: { kind: 'machine_not_found' } });
    const unknown = await fetch(url('processes/top'));
    expect(unknown.status).toBe(404);
    expect(await code(unknown)).toContain('machine_not_found');
    await test?.close();
    await start({ top: { kind: 'no_data' } });
    const empty = await fetch(url('processes/top'));
    expect(empty.status).toBe(404);
    expect(await code(empty)).toContain('process_data_not_found');
  });

  it.each(['at=yesterday', 'at=2026-12-05', 'x=1'])(
    'answers 400 for the invalid query %s without touching the repository',
    async (query) => {
      const { topCalls } = await start({ top: { kind: 'no_data' } });
      const response = await fetch(url(`processes/top?${query}`));
      expect(response.status).toBe(400);
      expect(topCalls).toEqual([]);
    },
  );
});

describe('D6 inventory route', () => {
  it('answers the first page with defaults (cpu_pct descending), keeps null as null, and issues a cursor', async () => {
    const { inventoryCalls } = await start({
      inventory: (q) => page(Math.min(q.limit, 120)),
    });
    const response = await fetch(url('processes/inventory'));
    expect(response.status).toBe(200);
    const body = inventoryViewSchema.parse(await response.json());
    expect(inventoryCalls[0]).toMatchObject({
      sort: 'cpu_pct',
      order: 'desc',
      offset: 0,
    });
    expect(body.items.length).toBe(inventoryCalls[0]!.limit - 1);
    expect(body.process_count).toBe(120);
    expect(body.captured_at).toBe(T.toISOString());
    expect(body.items[1]?.started_at).toBeNull();
    expect(body.items[2]?.cpu_pct).toBeNull();
    expect(body.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('has no next cursor on the last page', async () => {
    await start({ inventory: () => page(3) });
    const body = inventoryViewSchema.parse(
      await (await fetch(url('processes/inventory?limit=10'))).json(),
    );
    expect(body.items).toHaveLength(3);
    expect(body.next_cursor).toBeNull();
  });

  it('follows the cursor: the next call continues at the right offset with the same sort', async () => {
    const { inventoryCalls } = await start({
      inventory: (q) => page(Math.min(q.limit, 25), q.offset),
    });
    const first = inventoryViewSchema.parse(
      await (
        await fetch(url('processes/inventory?limit=10&sort=name&order=asc'))
      ).json(),
    );
    const next = await fetch(
      url(
        `processes/inventory?limit=10&sort=name&order=asc&cursor=${first.next_cursor}`,
      ),
    );
    expect(next.status).toBe(200);
    expect(inventoryCalls[1]).toMatchObject({
      sort: 'name',
      order: 'asc',
      offset: 10,
      limit: 11,
    });
  });

  it('answers cursor_expired when a newer inventory arrived between pages', async () => {
    let key = KEY;
    await start({
      inventory: (q) =>
        ({
          ...(page(Math.min(q.limit, 25)) as object),
          capturedKey: key,
        }) as InventoryRead,
    });
    const first = inventoryViewSchema.parse(
      await (await fetch(url('processes/inventory?limit=10'))).json(),
    );
    key = '2026-12-05T10:00:30.000000Z';
    const next = await fetch(
      url(`processes/inventory?limit=10&cursor=${first.next_cursor}`),
    );
    expect(next.status).toBe(400);
    expect(await code(next)).toContain('cursor_expired');
  });

  it('answers cursor_expired for a cursor older than 15 minutes', async () => {
    let clock = NOW;
    await start({ inventory: (q) => page(Math.min(q.limit, 25)) }, () => clock);
    const first = inventoryViewSchema.parse(
      await (await fetch(url('processes/inventory?limit=10'))).json(),
    );
    clock = new Date(NOW.getTime() + 16 * 60 * 1000);
    const next = await fetch(
      url(`processes/inventory?limit=10&cursor=${first.next_cursor}`),
    );
    expect(next.status).toBe(400);
    expect(await code(next)).toContain('cursor_expired');
  });

  it('refuses a cursor made for another sort or order, and a forged one, as cursor_invalid', async () => {
    const { inventoryCalls } = await start({
      inventory: (q) => page(Math.min(q.limit, 25)),
    });
    const first = inventoryViewSchema.parse(
      await (await fetch(url('processes/inventory?limit=10'))).json(),
    );
    for (const query of [
      `sort=name&limit=10&cursor=${first.next_cursor}`,
      `order=asc&limit=10&cursor=${first.next_cursor}`,
      'limit=10&cursor=forged',
    ]) {
      const response = await fetch(url(`processes/inventory?${query}`));
      expect(response.status).toBe(400);
      expect(await code(response)).toContain('cursor_invalid');
    }
    expect(inventoryCalls).toHaveLength(1);
  });

  it('answers 404 problems for an unknown machine and for no inventory yet', async () => {
    await start({ inventory: () => ({ kind: 'machine_not_found' }) });
    expect(await code(await fetch(url('processes/inventory')))).toContain(
      'machine_not_found',
    );
    await test?.close();
    await start({ inventory: () => ({ kind: 'no_data' }) });
    const empty = await fetch(url('processes/inventory'));
    expect(empty.status).toBe(404);
    expect(await code(empty)).toContain('process_data_not_found');
  });

  it.each([
    'limit=0',
    'limit=100000',
    'sort=command_line',
    'order=up',
    'name=a',
  ])(
    'answers 400 for the invalid query %s without touching the repository',
    async (query) => {
      const { inventoryCalls } = await start({
        inventory: () => ({ kind: 'no_data' }),
      });
      const response = await fetch(url(`processes/inventory?${query}`));
      expect(response.status).toBe(400);
      expect(inventoryCalls).toEqual([]);
    },
  );
});

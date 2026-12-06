import { afterEach, describe, expect, it } from 'vitest';
import {
  isHealthy,
  newHealthState,
  startHealthServer,
  STALE_AFTER_MS,
} from './health.js';

describe('isHealthy', () => {
  it('is healthy right after start (grace period)', () => {
    expect(isHealthy(newHealthState(0), 10_000)).toBe(true);
  });
  it('is unhealthy when nothing finished within the stale limit', () => {
    expect(isHealthy(newHealthState(0), STALE_AFTER_MS + 1)).toBe(false);
  });
  it('is healthy while cycles finish, including as a standby', () => {
    const s = newHealthState(0);
    s.lastCycleAt = 100_000;
    s.lastStatus = 'not_leader';
    expect(isHealthy(s, 120_000)).toBe(true);
  });
  it('is unhealthy when the database failed', () => {
    const s = newHealthState(0);
    s.databaseOk = false;
    expect(isHealthy(s, 1)).toBe(false);
  });
});

describe('health server', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it('answers 200 on /healthz and 404 elsewhere, with no machine data', async () => {
    const state = newHealthState(Date.now());
    const srv = await startHealthServer(state, 0);
    close = srv.close;
    const ok = await fetch(`http://127.0.0.1:${srv.port}/healthz`);
    expect(ok.status).toBe(200);
    expect(Object.keys(await ok.json()).sort()).toEqual([
      'last_cycle',
      'last_cycle_age_s',
      'status',
    ]);
    expect((await fetch(`http://127.0.0.1:${srv.port}/other`)).status).toBe(
      404,
    );
    expect(
      (await fetch(`http://127.0.0.1:${srv.port}/healthz`, { method: 'POST' }))
        .status,
    ).toBe(404);
  });
  it('answers 503 when unhealthy', async () => {
    const state = newHealthState(Date.now());
    state.databaseOk = false;
    const srv = await startHealthServer(state, 0);
    close = srv.close;
    expect((await fetch(`http://127.0.0.1:${srv.port}/healthz`)).status).toBe(
      503,
    );
  });
});

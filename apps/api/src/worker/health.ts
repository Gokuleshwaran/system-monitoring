// The worker's health endpoint (E9-4): `GET /healthz` on its own port. 200 while cycles keep finishing, 503 when
// the last finished cycle is older than the stale limit or the database cannot be reached. It says nothing about
// machines or alerts, only whether the worker is alive and working.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export const STALE_AFTER_MS = 45_000;

export interface HealthState {
  readonly startedAt: number;
  lastCycleAt: number | null;
  lastStatus: 'evaluated' | 'not_leader' | 'failed' | null;
  databaseOk: boolean;
}

export function newHealthState(now: number): HealthState {
  return {
    startedAt: now,
    lastCycleAt: null,
    lastStatus: null,
    databaseOk: true,
  };
}

/** Healthy when the database answered and a cycle (leader or standby) finished recently; a new start gets a grace period. */
export function isHealthy(state: HealthState, now: number): boolean {
  if (!state.databaseOk) return false;
  const reference = state.lastCycleAt ?? state.startedAt;
  return now - reference <= STALE_AFTER_MS;
}

export function startHealthServer(
  state: HealthState,
  port: number,
  now: () => number = Date.now,
): Promise<{ port: number; server: Server; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/healthz') {
      res.writeHead(404).end();
      return;
    }
    const healthy = isHealthy(state, now());
    res.writeHead(healthy ? 200 : 503, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    });
    res.end(
      JSON.stringify({
        status: healthy ? 'ok' : 'unhealthy',
        last_cycle_age_s:
          state.lastCycleAt === null
            ? null
            : Math.round((now() - state.lastCycleAt) / 1000),
        last_cycle: state.lastStatus,
      }),
    );
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        server,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

// The same scenarios through the real HTTPS client and a real socket (E5-11): the fake API runs as an HTTPS
// server, failures are real (a destroyed socket, a request that is never answered, a 503 with Retry-After).
// Time still comes from the world clock, so the backoff does not slow the test down. Skipped, with a warning,
// on a machine whose security software re-signs even loopback TLS; CI always runs it.
import { afterEach, describe, expect, it } from 'vitest';
import { loopbackTlsIsIntercepted } from '../testing/loopback-tls.js';
import { FakeApi } from '../testing/fake-api.js';
import { startFakeApiServer } from '../testing/fake-api-server.js';
import type { FakeApiServer } from '../testing/fake-api-server.js';
import { TransportClient, staticCredentials } from '../transport/index.js';
import { World } from './world.js';

const intercepted = await loopbackTlsIsIntercepted();
if (intercepted) {
  console.warn(
    'Loopback TLS is intercepted on this machine: the network scenarios are skipped here (they run in CI).',
  );
}

let world: World | undefined;
let server: FakeApiServer | undefined;
let client: TransportClient | undefined;
afterEach(async () => {
  client?.close();
  world?.dispose();
  await server?.close();
  world = undefined;
  server = undefined;
  client = undefined;
});

async function setup(): Promise<{ world: World; api: FakeApi }> {
  const ref: { world?: World } = {};
  const api = new FakeApi({
    now: () => new Date(ref.world?.now ?? Date.now()),
  });
  server = await startFakeApiServer(api);
  client = new TransportClient({
    serverUrl: server.url,
    credentials: staticCredentials('agent-1', 'network-scenario-secret'),
    ca: [server.certPem],
    agentVersion: '0.0.0-scenario',
    connectTimeoutMs: 2000,
    requestTimeoutMs: 400,
  });
  const poster = client;
  const created = new World({ api, poster: () => poster });
  ref.world = created;
  world = created;
  return { world: created, api };
}

describe.skipIf(intercepted)('delivery over the real transport', () => {
  it('delivers exactly once through dropped connections, timeouts, 503, 429 and lost acknowledgements', async () => {
    const { world: w, api } = await setup();
    await w.heartbeat.beat();
    expect(w.identity.verifiedIp).toBe('10.0.0.11');
    w.collect(40);
    api.enqueue(
      { kind: 'drop' },
      { kind: 'timeout' },
      { kind: 'problem', code: 'storage_unavailable', retryAfterSeconds: 10 },
      { kind: 'problem', code: 'rate_limited', retryAfterSeconds: 20 },
      { kind: 'status', status: 502, text: '<html>bad gateway</html>' },
      { kind: 'accept_then_drop' },
    );
    await w.tickUntil(
      () =>
        w.store.stats().pendingSamples === 0 &&
        w.store.stats().batchCount === 0,
      400,
    );
    const stored = w.serverTimes;
    expect(new Set(stored).size).toBe(stored.length);
    expect(stored).toHaveLength(40);
    expect([...stored].sort((a, b) => a - b)).toEqual(w.collected);
    expect(w.deliverer.counters.alreadyAcceptedBatches).toBe(1);
    // Every request carried the credential and its own request id.
    const ids = api.requests.map((request) => request.requestId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('stops when the credential is revoked and resumes with the same queue', async () => {
    const { world: w, api } = await setup();
    await w.heartbeat.beat();
    w.collect(10);
    api.enqueue({ kind: 'problem', code: 'credential_revoked' });
    await w.tickUntil(() => w.loop.status.state === 'revoked', 50);
    expect(
      w.store.stats().pendingSamples + w.store.stats().batchCount,
    ).toBeGreaterThan(0);
    w.loop.resume();
    await w.tickUntil(
      () =>
        w.store.stats().pendingSamples === 0 &&
        w.store.stats().batchCount === 0,
      100,
    );
    expect(w.serverTimes).toHaveLength(10);
  });
});

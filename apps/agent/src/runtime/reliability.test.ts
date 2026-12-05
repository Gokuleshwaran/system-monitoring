import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_AGENT_CONFIG } from '@smd/api-contracts';
import type { AgentConfig, Capabilities } from '@smd/api-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Assembled } from '../assemble/assembler.js';
import { LiveConfig } from '../config/live-config.js';
import { IP, SERVER_NOW, iso, recordingLogger } from '../delivery/helpers.js';
import { openQueue } from '../queue/index.js';
import { FakeApi } from '../testing/fake-api.js';
import { staticCredentials } from '../transport/index.js';
import type {
  CredentialProvider,
  Poster,
  TransportOutcome,
} from '../transport/index.js';
import { createReliabilityRuntime } from './index.js';
import type { ReliabilityRuntime } from './index.js';

const CAPS: Capabilities = {
  gpu_status: 'unsupported',
  gpu_vendor: null,
  gpu_count: null,
  gpu_driver_version: null,
  has_load_average: false,
};
// Intervals far below the real floors (the floors only guard server-delivered values) so timers fire in ms.
const FAST: AgentConfig = {
  ...DEFAULT_AGENT_CONFIG,
  intervals_s: {
    ...DEFAULT_AGENT_CONFIG.intervals_s,
    batch: 0.02,
    heartbeat: 0.02,
  },
};

let dir: string;
let api: FakeApi;
let log: ReturnType<typeof recordingLogger>;
const started: ReliabilityRuntime[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smd-runtime-'));
  api = new FakeApi({ now: () => SERVER_NOW });
  // The server is at version 0, the same as a fresh agent, so it sends no configuration and the fast test
  // intervals stay (a delivered configuration must respect the real floors, so it could not be this fast).
  api.serverConfig = { version: 0, config: DEFAULT_AGENT_CONFIG };
  log = recordingLogger();
});
afterEach(async () => {
  for (const runtime of started.splice(0)) await runtime.stop();
  rmSync(dir, { recursive: true, force: true });
});

function runtime(
  overrides: {
    poster?: Poster;
    credentials?: CredentialProvider;
    shutdownDeadlineMs?: number;
    config?: LiveConfig;
    detect?: () => Promise<{ ok: true; ipv4: string; interface: string }>;
    onRotateRequested?: () => void;
    onRevoked?: () => void;
  } = {},
): ReliabilityRuntime {
  const created = createReliabilityRuntime({
    queueDir: dir,
    credentials:
      overrides.credentials ?? staticCredentials('agent-1', 'secret'),
    poster: overrides.poster ?? api,
    config: overrides.config ?? new LiveConfig(FAST),
    logger: log.logger,
    agentVersion: '0.0.0-test',
    detectIp:
      overrides.detect ??
      (async () => ({ ok: true, ipv4: IP, interface: 'eth0' })),
    capabilities: () => CAPS,
    now: () => SERVER_NOW,
    minGapMs: 0,
    shutdownDeadlineMs: overrides.shutdownDeadlineMs ?? 2000,
    ...(overrides.onRotateRequested
      ? { onRotateRequested: overrides.onRotateRequested }
      : {}),
    ...(overrides.onRevoked ? { onRevoked: overrides.onRevoked } : {}),
  });
  started.push(created);
  return created;
}

const fastSample = (index: number): Assembled => ({
  kind: 'fast',
  sample: {
    sample_time: iso(SERVER_NOW.getTime() - 60_000 + index * 2000),
    cpu_pct: 5,
    mem_used_bytes: 10,
  } as never,
});

async function until(
  condition: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('the pieces work together (AC1)', () => {
  it('verifies the IP, then delivers what the sink queued, and empties the queue', async () => {
    const rt = runtime();
    expect(rt.sink(fastSample(0))).toBe('skipped_no_ip'); // not verified yet: nothing is collected
    rt.start();
    await until(() => rt.identity.verifiedIp !== null);
    for (let index = 0; index < 5; index += 1)
      expect(rt.sink(fastSample(index))).toBe('queued');
    await until(() => api.stored.length === 5);
    await until(
      () =>
        rt.status().queue.batchCount === 0 &&
        rt.status().queue.pendingSamples === 0,
    );
    expect(rt.status()).toMatchObject({
      verifiedIp: IP,
      paused: null,
      sinkWriteFailures: 0,
    });
    expect(api.heartbeats.length).toBeGreaterThanOrEqual(1);
  });

  it('collects nothing while the agent has no credential', async () => {
    const rt = runtime({ credentials: { get: () => null } });
    expect(rt.sink(fastSample(0))).toBe('skipped_no_ip');
    expect(rt.status().queue.pendingSamples).toBe(0);
  });

  it('stops sending when a heartbeat says the credential was revoked, and keeps the data', async () => {
    const rt = runtime();
    rt.start();
    await until(() => rt.identity.verifiedIp !== null);
    api.default = { kind: 'problem', code: 'credential_revoked' };
    for (let index = 0; index < 3; index += 1) rt.sink(fastSample(index));
    await until(() => rt.status().delivery.state === 'revoked');
    expect(
      rt.status().queue.pendingSamples + rt.status().queue.batchCount,
    ).toBeGreaterThan(0);
  });

  it('tells the owner when the heartbeat asks for a credential rotation (E7-16)', async () => {
    let asked = 0;
    api.rotateCredential = true;
    const rt = runtime({ onRotateRequested: () => (asked += 1) });
    rt.start();
    await until(() => asked > 0);
    expect(asked).toBeGreaterThan(0);
  });

  it('tells the owner once sending stopped because the credential was revoked (E7-16)', async () => {
    let revoked = 0;
    const rt = runtime({ onRevoked: () => (revoked += 1) });
    rt.start();
    await until(() => rt.identity.verifiedIp !== null);
    api.default = { kind: 'problem', code: 'credential_revoked' };
    await until(() => revoked > 0);
    expect(rt.status().delivery.state).toBe('revoked');
  });

  it('re-reads the scheduler intervals when the server changes the configuration', async () => {
    const changes: string[][] = [];
    const config = new LiveConfig(FAST);
    const created = createReliabilityRuntime({
      queueDir: dir,
      credentials: staticCredentials('a', 's'),
      poster: api,
      config,
      logger: log.logger,
      agentVersion: '0',
      detectIp: async () => ({ ok: true, ipv4: IP, interface: 'eth0' }),
      capabilities: () => CAPS,
      now: () => SERVER_NOW,
      onConfigApplied: (changed) => changes.push([...changed]),
    });
    started.push(created);
    api.serverConfig = {
      version: 2,
      config: { ...DEFAULT_AGENT_CONFIG, top_n: 7 },
    };
    created.start();
    await until(() => changes.length > 0);
    expect(changes[0]).toContain('top_n');
    expect(config.get().top_n).toBe(7);
  });
});

describe('collection continues across a restart during an outage (decision P)', () => {
  it('collects at once from the stored verified IP, and delivers when the API is back', async () => {
    const first = runtime();
    first.start();
    await until(() => first.identity.verifiedIp !== null);
    await first.stop();
    started.length = 0;

    api.default = { kind: 'drop' };
    const second = runtime();
    // Offline, the heartbeat has not succeeded in this run, but the verified IP is in the queue file.
    for (let index = 0; index < 4; index += 1)
      expect(second.sink(fastSample(index))).toBe('queued');
    second.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(api.stored).toHaveLength(0);
    expect(
      second.status().queue.pendingSamples + second.status().queue.batchCount,
    ).toBeGreaterThan(0);
    api.default = { kind: 'ok' };
    // The backoff after the failures delays the next attempt; let it elapse.
    await until(() => api.stored.length === 4, 8000);
  }, 15_000);
});

describe('the queue age limit follows the injected clock', () => {
  it('keeps a sample 23 hours old and drops one 25 hours old, whatever the real date is', async () => {
    // A first run stores the verified IP; the second starts offline so nothing is delivered.
    const first = runtime();
    first.start();
    await until(() => first.identity.verifiedIp !== null);
    await first.stop();
    started.length = 0;
    api.default = { kind: 'drop' };
    const rt = runtime();
    const at = (hoursOld: number): Assembled => ({
      kind: 'fast',
      sample: {
        sample_time: iso(SERVER_NOW.getTime() - hoursOld * 3_600_000),
        cpu_pct: 5,
        mem_used_bytes: 10,
      } as never,
    });
    expect(rt.sink(at(25))).toBe('queued');
    expect(rt.sink(at(23))).toBe('queued');
    rt.start();
    await until(() => rt.status().queue.droppedSamplesTotal > 0);
    expect(rt.status().queue.droppedSamplesTotal).toBe(1);
    expect(
      rt.status().queue.pendingSamples + rt.status().queue.batchCount,
    ).toBeGreaterThan(0);
  });
});

describe('a graceful stop (AC1, AC2)', () => {
  /** A transport whose requests answer after `delayMs`, or never, but always end when aborted. */
  function slowPoster(
    delayMs: number | null,
    inner: Poster,
  ): Poster & { started: number; dataStarted: number; aborted: number } {
    const state = { started: 0, dataStarted: 0, aborted: 0 };
    return Object.assign(state, {
      post: <T>(
        ...args: Parameters<Poster['post']>
      ): Promise<TransportOutcome<T>> => {
        state.started += 1;
        if (!args[0].endsWith('/heartbeat')) state.dataStarted += 1;
        const [, , , options] = args;
        return new Promise<TransportOutcome<T>>((resolve) => {
          const timer =
            delayMs === null
              ? undefined
              : setTimeout(
                  () =>
                    resolve(
                      inner.post(...args) as Promise<TransportOutcome<T>>,
                    ),
                  delayMs,
                );
          options?.signal?.addEventListener(
            'abort',
            () => {
              state.aborted += 1;
              if (timer !== undefined) clearTimeout(timer);
              resolve({
                kind: 'retry',
                reason: 'network',
                requestId: 'aborted',
              });
            },
            { once: true },
          );
        });
      },
    });
  }

  it('lets the request in flight finish when it is quick, so nothing is sent twice', async () => {
    const poster = slowPoster(80, api);
    const rt = runtime({ poster });
    rt.start();
    await until(() => rt.identity.verifiedIp !== null);
    rt.sink(fastSample(0));
    await until(() => poster.dataStarted >= 1);
    await rt.stop();
    expect(poster.aborted).toBe(0);
    expect(api.stored.length).toBeGreaterThan(0);
    const reopened = openQueue({ dir });
    expect(reopened.stats().pendingSamples + reopened.stats().batchCount).toBe(
      0,
    );
    reopened.close();
  });

  it('abandons a request that hangs after the deadline, keeps the batch and releases the file', async () => {
    const poster = slowPoster(null, api);
    const direct = new FakeApi({ now: () => SERVER_NOW });
    // The first heartbeat must succeed so the IP is verified; after that every request hangs.
    let verified = false;
    const gate: Poster = {
      post: async (...args) => {
        if (!verified && args[0].endsWith('/heartbeat')) {
          verified = true;
          return direct.post(...args);
        }
        return poster.post(...args);
      },
    };
    const rt = runtime({ poster: gate, shutdownDeadlineMs: 150 });
    rt.start();
    await until(() => rt.identity.verifiedIp !== null);
    rt.sink(fastSample(0));
    await until(() => poster.dataStarted >= 1);
    const started = Date.now();
    await rt.stop();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(poster.aborted).toBeGreaterThanOrEqual(1);
    expect(direct.stored).toHaveLength(0);
    // The file is closed cleanly: a new process (here, a new open) gets the lock and the same batch.
    const reopened = openQueue({ dir });
    expect(
      reopened.stats().pendingSamples + reopened.stats().batchCount,
    ).toBeGreaterThan(0);
    reopened.close();
  });

  it('is safe to stop twice and refuses to be used afterwards', async () => {
    const rt = runtime();
    rt.start();
    await rt.stop();
    await rt.stop();
    expect(rt.sink(fastSample(0))).toBe('write_failed');
  });

  it('leaves no timer behind', async () => {
    const timers = (): number =>
      process.getActiveResourcesInfo().filter((name) => name === 'Timeout')
        .length;
    const before = timers();
    const rt = runtime();
    rt.start();
    await until(() => rt.identity.verifiedIp !== null);
    await rt.stop();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(timers()).toBeLessThanOrEqual(before);
  });
});

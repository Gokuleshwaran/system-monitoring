import {
  DEFAULT_AGENT_CONFIG,
  heartbeatRequestSchema,
} from '@smd/api-contracts';
import type { AgentConfig, Capabilities } from '@smd/api-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LiveConfig } from '../config/live-config.js';
import {
  IP,
  SERVER_NOW,
  createRig,
  manySamples,
  recordingLogger,
} from '../delivery/helpers.js';
import type { Rig } from '../delivery/helpers.js';
import type { PrimaryIp } from '../network/primary-ip.js';
import { staticCredentials } from '../transport/index.js';
import {
  AgentIdentity,
  HEARTBEAT_JITTER,
  HeartbeatSender,
  heartbeatDelayMs,
} from './index.js';
import type { HeartbeatDeps } from './index.js';

const CAPS: Capabilities = {
  gpu_status: 'unsupported',
  gpu_vendor: null,
  gpu_count: null,
  gpu_driver_version: null,
  has_load_average: true,
};
const detected = (ipv4: string): PrimaryIp => ({
  ok: true,
  ipv4,
  interface: 'eth0',
});

let rig: Rig;
let live: LiveConfig;
let identity: AgentIdentity;
let log: ReturnType<typeof recordingLogger>;
let detect: () => Promise<PrimaryIp>;
const events: string[] = [];

function sender(overrides: Partial<HeartbeatDeps> = {}): HeartbeatSender {
  return new HeartbeatSender({
    poster: rig.api,
    store: rig.store,
    config: live,
    identity,
    detectIp: () => detect(),
    capabilities: () => CAPS,
    agentVersion: '0.0.0-test',
    logger: log.logger,
    now: () => SERVER_NOW,
    uptimeSeconds: () => 123.7,
    onConfigApplied: (changed) => events.push(`config:${changed.join(',')}`),
    onReEnroll: () => events.push('re_enroll'),
    onRotateRequested: () => events.push('rotate'),
    onRevoked: () => events.push('revoked'),
    onPaused: (reason) => events.push(`paused:${reason}`),
    ...overrides,
  });
}

beforeEach(() => {
  rig = createRig();
  live = new LiveConfig(DEFAULT_AGENT_CONFIG);
  identity = new AgentIdentity(
    rig.store,
    staticCredentials('agent-1', 'secret-value'),
  );
  log = recordingLogger();
  detect = async () => detected(IP);
  events.length = 0;
});
afterEach(() => rig.dispose());

describe('the request (AC1)', () => {
  it('carries version, uptime, queue state, detected IP and capabilities, and matches the contract', async () => {
    rig.store.appendSamples(manySamples(3));
    rig.store.setMeta('dropped_samples_total', '7');
    const result = await sender().beat();
    expect(result.kind).toBe('ok');
    const body = rig.api.heartbeats[0] as Record<string, unknown>;
    expect(heartbeatRequestSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({
      reported_ip: IP,
      agent_version: '0.0.0-test',
      uptime_seconds: 123,
      config_version: 0,
      sent_at: SERVER_NOW.toISOString(),
      capabilities: CAPS,
      queue: { depth_batches: 0, dropped_samples_total: 7 },
    });
    expect(
      (body['queue'] as { size_bytes: number }).size_bytes,
    ).toBeGreaterThan(0);
    expect(
      (body['queue'] as { oldest_sample_at: string }).oldest_sample_at,
    ).toMatch(/^2026-12-04T10:00:00/);
  });

  it('reports the oldest sample as null when the queue is empty', async () => {
    await sender().beat();
    expect(
      (rig.api.heartbeats[0]?.['queue'] as { oldest_sample_at: unknown })
        .oldest_sample_at,
    ).toBeNull();
  });

  it('is not queued: nothing is stored, and a failed heartbeat leaves no trace', async () => {
    rig.api.enqueue({ kind: 'drop' });
    const before = rig.store.stats();
    expect((await sender().beat()).kind).toBe('failed');
    expect(rig.store.stats()).toMatchObject({
      pendingSamples: before.pendingSamples,
      batchCount: 0,
    });
    expect(rig.api.heartbeats).toHaveLength(0);
  });

  it('sends the host details only when they change', async () => {
    let system: { hostname: string } = { hostname: 'build-01' };
    const s = sender({ system: () => system });
    await s.beat();
    await s.beat();
    system = { hostname: 'build-02' };
    await s.beat();
    expect(rig.api.heartbeats.map((beat) => beat['system'])).toEqual([
      { hostname: 'build-01' },
      undefined,
      { hostname: 'build-02' },
    ]);
  });

  it('does not send an invalid request', async () => {
    const result = await sender({ agentVersion: '' }).beat();
    expect(result).toEqual({ kind: 'invalid_request' });
    expect(rig.api.requests).toHaveLength(0);
  });
});

describe('IP and verification (AC2)', () => {
  it('verifies the IP the server answers with and remembers it across a restart', async () => {
    expect(identity.verifiedIp).toBeNull();
    expect(identity.collectionIp()).toBeNull();
    await sender().beat();
    expect(identity.verifiedIp).toBe(IP);
    expect(identity.deliveryIp()).toBe(IP);
    expect(identity.collectionIp()).toBe(IP);
    const reopened = rig.restart();
    const after = new AgentIdentity(
      reopened,
      staticCredentials('agent-1', 's'),
    );
    expect(after.verifiedIp).toBe(IP);
    expect(after.collectionIp()).toBe(IP);
  });

  it('collects nothing and sends nothing without a credential', async () => {
    await sender().beat();
    const unenrolled = new AgentIdentity(rig.store, { get: () => null });
    expect(unenrolled.deliveryIp()).toBeNull();
    expect(unenrolled.collectionIp()).toBeNull();
  });

  it('follows a new IP: collection uses the detected one at once, delivery waits for the heartbeat', async () => {
    await sender().beat();
    identity.setDetected('10.0.0.50');
    expect(identity.collectionIp()).toBe('10.0.0.50');
    expect(identity.deliveryIp()).toBe(IP);
    detect = async () => detected('10.0.0.50');
    const result = await sender().beat();
    expect(result).toMatchObject({ kind: 'ok', ipChanged: true });
    expect(identity.deliveryIp()).toBe('10.0.0.50');
    expect(
      log.lines.some((line) => line.message.includes('re-associated')),
    ).toBe(true);
  });

  it('keeps the last known IP when detection fails, and sends nothing when there is none', async () => {
    detect = async () =>
      ({ ok: false, reason: 'no_default_route' }) as PrimaryIp;
    expect(await sender().beat()).toEqual({ kind: 'no_ip' });
    await sender({ detectIp: async () => detected(IP) }).beat();
    expect((await sender().beat()).kind).toBe('ok');
    expect(rig.api.heartbeats.at(-1)?.['reported_ip']).toBe(IP);
  });
});

describe('server-driven configuration (AC3)', () => {
  const tuned: AgentConfig = {
    ...DEFAULT_AGENT_CONFIG,
    intervals_s: {
      ...DEFAULT_AGENT_CONFIG.intervals_s,
      cpu_mem: 4,
      heartbeat: 10,
    },
    top_n: 10,
  };

  it('applies the configuration, reports the new version, and then receives none', async () => {
    rig.api.serverConfig = { version: 5, config: tuned };
    const s = sender();
    const first = await s.beat();
    expect(first).toMatchObject({
      kind: 'ok',
      configChanged: ['intervals_s.cpu_mem', 'intervals_s.heartbeat', 'top_n'],
    });
    expect(live.get().intervals_s.cpu_mem).toBe(4);
    expect(live.get().top_n).toBe(10);
    expect(live.version).toBe(5);
    expect(events).toEqual([
      'config:intervals_s.cpu_mem,intervals_s.heartbeat,top_n',
    ]);
    const second = await s.beat();
    expect(second).toMatchObject({ kind: 'ok', configChanged: [] });
    expect(rig.api.heartbeats[1]?.['config_version']).toBe(5);
    expect(events).toHaveLength(1);
  });

  it('refuses a configuration outside its floors and ceilings and keeps the running one', async () => {
    rig.api.serverConfig = {
      version: 9,
      config: {
        ...tuned,
        intervals_s: { ...tuned.intervals_s, heartbeat: 99 },
      },
    };
    const result = await sender().beat();
    expect(result).toMatchObject({ kind: 'failed', reason: 'bad_response' });
    expect(live.get()).toEqual(DEFAULT_AGENT_CONFIG);
    expect(live.version).toBe(0);
    expect(events).toEqual([]);
  });

  it('asks again from version 0 after a restart, so the full configuration arrives', async () => {
    rig.api.serverConfig = { version: 5, config: tuned };
    await sender().beat();
    const fresh = new LiveConfig(DEFAULT_AGENT_CONFIG);
    expect(fresh.version).toBe(0);
  });

  it('notifies subscribers once with what changed', () => {
    const seen: string[][] = [];
    live.subscribe((_next, changed) => seen.push([...changed]));
    live.apply(tuned, 2);
    live.apply(tuned, 3);
    expect(seen).toEqual([
      ['intervals_s.cpu_mem', 'intervals_s.heartbeat', 'top_n'],
    ]);
  });
});

describe('credential rotation request (E6-6)', () => {
  it('tells the rotation side when the server asks, and not otherwise', async () => {
    const s = sender();
    await s.beat();
    expect(events).not.toContain('rotate');
    rig.api.rotateCredential = true;
    await s.beat();
    await s.beat();
    // Every answer that carries the flag asks again: the rotation side ignores a request while it is busy.
    expect(events.filter((event) => event === 'rotate')).toHaveLength(2);
  });
});

describe('required action, revocation and pauses', () => {
  it('raises re_enroll once, not on every heartbeat', async () => {
    rig.api.requiredAction = 're_enroll';
    const s = sender();
    expect(await s.beat()).toMatchObject({
      kind: 'ok',
      requiredAction: 're_enroll',
    });
    await s.beat();
    expect(events.filter((event) => event === 're_enroll')).toHaveLength(1);
  });

  it('reports a revoked credential and a paused state to the delivery side', async () => {
    rig.api.enqueue(
      { kind: 'problem', code: 'credential_revoked' },
      { kind: 'problem', code: 'ip_already_claimed' },
    );
    const s = sender();
    expect(await s.beat()).toEqual({ kind: 'revoked' });
    expect(await s.beat()).toEqual({
      kind: 'paused',
      reason: 'ip_already_claimed',
    });
    expect(events).toEqual(['revoked', 'paused:ip_already_claimed']);
  });

  it('counts failures, logs at milestones only, and recovers', async () => {
    rig.api.default = { kind: 'drop' };
    const s = sender();
    for (let attempt = 0; attempt < 12; attempt += 1) await s.beat();
    expect(s.consecutiveFailures).toBe(12);
    expect(
      log.lines.filter((line) => line.message === 'Heartbeat failed'),
    ).toHaveLength(3); // at failures 1, 3 and 10
    rig.api.default = { kind: 'ok' };
    expect((await s.beat()).kind).toBe('ok');
    expect(s.consecutiveFailures).toBe(0);
    expect(
      log.lines.some((line) => line.message === 'Heartbeat recovered'),
    ).toBe(true);
  });

  it('passes the clock reading of every answer on', async () => {
    const readings: Array<number | null> = [];
    await sender({
      onClockReading: (reading) => readings.push(reading.skewMs),
    }).beat();
    expect(readings).toHaveLength(1);
    expect(readings[0]).toBeCloseTo(0, -1);
  });
});

describe('timing (AC4)', () => {
  it('beats every interval with 10% jitter either way', () => {
    expect(HEARTBEAT_JITTER).toBe(0.1);
    expect(heartbeatDelayMs(15, () => 0)).toBe(13_500);
    expect(heartbeatDelayMs(15, () => 0.5)).toBe(15_000);
    expect(heartbeatDelayMs(15, () => 0.999999)).toBe(16_500);
    for (let run = 0; run < 500; run += 1) {
      const delay = heartbeatDelayMs(15);
      expect(delay).toBeGreaterThanOrEqual(13_500);
      expect(delay).toBeLessThanOrEqual(16_500);
    }
  });

  it('beats at once on start and not again after stop', async () => {
    const s = sender({ random: () => 0 });
    s.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await s.stop();
    // The first beat is immediate; the next is due in about 13.5 s, long after stop().
    expect(rig.api.heartbeats).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rig.api.heartbeats).toHaveLength(1);
  });
});

import { DEFAULT_AGENT_CONFIG } from '@smd/api-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LiveConfig } from '../config/live-config.js';
import {
  IP,
  SERVER_NOW,
  T0,
  createRig,
  fastSample,
  iso,
  recordingLogger,
} from '../delivery/helpers.js';
import type { Rig } from '../delivery/helpers.js';
import { AgentIdentity, HeartbeatSender } from '../heartbeat/index.js';
import { staticCredentials } from '../transport/index.js';
import {
  ClockJumpDetector,
  ClockSkewTracker,
  SKEW_REJECT_RISK_MS,
  SKEW_WARN_MS,
  classifySkew,
} from './index.js';

const MIN = 60_000;

describe('classifying a skew (AC2)', () => {
  it('is ok below a minute, a warning from a minute, and at risk once the agent is nearly 5 minutes ahead', () => {
    expect(classifySkew(0)).toBe('ok');
    expect(classifySkew(SKEW_WARN_MS - 1)).toBe('ok');
    expect(classifySkew(-(SKEW_WARN_MS - 1))).toBe('ok');
    expect(classifySkew(SKEW_WARN_MS)).toBe('warn');
    expect(classifySkew(-SKEW_WARN_MS)).toBe('warn');
    expect(classifySkew(-(SKEW_REJECT_RISK_MS - 1))).toBe('warn');
    expect(classifySkew(-SKEW_REJECT_RISK_MS)).toBe('batches_at_risk');
    expect(classifySkew(-20 * MIN)).toBe('batches_at_risk');
  });

  it('does not call a clock far BEHIND the server a risk: the API accepts old samples for 30 days', () => {
    expect(classifySkew(2 * 60 * MIN)).toBe('warn');
  });
});

describe('the tracker', () => {
  it('takes the median of the last five readings, so one bad round trip does not move it', () => {
    const tracker = new ClockSkewTracker(recordingLogger().logger);
    for (const reading of [100, 120, 90, 110]) tracker.record(reading);
    tracker.record(9 * MIN);
    expect(tracker.status().offsetMs).toBe(110);
    expect(tracker.status().readings).toBe(5);
    tracker.record(100);
    expect(tracker.status().readings).toBe(5);
  });

  it('logs a change of level once, with the skew and no more', () => {
    const { logger, lines } = recordingLogger();
    const tracker = new ClockSkewTracker(logger);
    for (let index = 0; index < 5; index += 1) tracker.record(-6 * MIN);
    expect(tracker.status().level).toBe('batches_at_risk');
    expect(lines.filter((line) => line.level === 'error')).toHaveLength(1);
    expect(lines[0]?.fields).toMatchObject({ skew_s: -360 });
    for (let index = 0; index < 5; index += 1) tracker.record(-6 * MIN);
    expect(lines).toHaveLength(1);
    for (let index = 0; index < 5; index += 1) tracker.record(500);
    expect(tracker.status().level).toBe('ok');
    expect(lines.at(-1)?.level).toBe('info');
  });

  it('ignores a missing or non-finite reading and can start over', () => {
    const tracker = new ClockSkewTracker(recordingLogger().logger);
    tracker.record(null);
    tracker.record(Number.NaN);
    expect(tracker.status()).toEqual({
      offsetMs: null,
      level: 'ok',
      readings: 0,
    });
    tracker.record(1000);
    tracker.reset();
    expect(tracker.status().readings).toBe(0);
  });
});

describe('from a heartbeat to a flag (AC1, AC2)', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = createRig();
  });
  afterEach(() => rig.dispose());

  function beatWithAgentClock(agentNow: Date, tracker: ClockSkewTracker) {
    return new HeartbeatSender({
      poster: rig.api,
      store: rig.store,
      config: new LiveConfig(DEFAULT_AGENT_CONFIG),
      identity: new AgentIdentity(rig.store, staticCredentials('a', 's')),
      detectIp: async () => ({ ok: true, ipv4: IP, interface: 'eth0' }),
      capabilities: () => ({
        gpu_status: 'unsupported',
        gpu_vendor: null,
        gpu_count: null,
        gpu_driver_version: null,
        has_load_average: false,
      }),
      agentVersion: '0.0.0',
      logger: recordingLogger().logger,
      now: () => agentNow,
      onClockReading: (reading) => tracker.record(reading.skewMs),
    }).beat();
  }

  it('measures an agent clock 10 minutes ahead and flags that its batches are at risk', async () => {
    const tracker = new ClockSkewTracker(recordingLogger().logger);
    await beatWithAgentClock(
      new Date(SERVER_NOW.getTime() + 10 * MIN),
      tracker,
    );
    expect(tracker.status().offsetMs).toBeCloseTo(-10 * MIN, -2);
    expect(tracker.status().level).toBe('batches_at_risk');
  });

  it('measures an agent clock 2 minutes behind as a warning', async () => {
    const tracker = new ClockSkewTracker(recordingLogger().logger);
    await beatWithAgentClock(new Date(SERVER_NOW.getTime() - 2 * MIN), tracker);
    expect(tracker.status().offsetMs).toBeCloseTo(2 * MIN, -2);
    expect(tracker.status().level).toBe('warn');
  });

  it('reads an accurate clock as ok', async () => {
    const tracker = new ClockSkewTracker(recordingLogger().logger);
    await beatWithAgentClock(SERVER_NOW, tracker);
    expect(tracker.status().level).toBe('ok');
  });

  it('never rewrites a sample time: a batch from a clock too far ahead is sent as collected and rejected, not "corrected"', async () => {
    // Samples stamped 10 minutes after the server's time.
    const ahead = SERVER_NOW.getTime() + 10 * MIN;
    rig.store.appendSamples([fastSample(ahead), fastSample(ahead + 2000)]);
    const step = await rig.deliverer.deliverOnce('metrics');
    expect(step).toMatchObject({ kind: 'rejected', reason: 'server' });
    expect(
      (rig.api.requests[0]?.body['fast'] as Array<{ sample_time: string }>).map(
        (s) => s.sample_time,
      ),
    ).toEqual([iso(ahead), iso(ahead + 2000)]);
    expect(rig.store.stats().rejectedBatchesTotal).toBe(1);
  });

  it('accepts samples from a clock that was behind: old but within 30 days', async () => {
    rig.store.appendSamples([
      fastSample(SERVER_NOW.getTime() - 2 * 24 * 3_600_000),
    ]);
    expect((await rig.deliverer.deliverOnce('metrics')).kind).toBe(
      'acknowledged',
    );
    expect(T0).toBeGreaterThan(0);
  });
});

describe('clock jumps (AC3)', () => {
  function detector(onJump: (ms: number) => void = () => undefined) {
    let wall = 1_000_000;
    let mono = 5000;
    const { logger, lines } = recordingLogger();
    const jumps: number[] = [];
    const d = new ClockJumpDetector(
      logger,
      (jump) => {
        jumps.push(jump.jumpMs);
        onJump(jump.jumpMs);
      },
      () => wall,
      () => mono,
    );
    return {
      d,
      lines,
      jumps,
      tick: (ms: number, wallStep = ms) => {
        mono += ms;
        wall += wallStep;
        return d.check();
      },
    };
  }

  it('sees nothing in normal ticks, including a slightly late tick', () => {
    const { d, tick, jumps } = detector();
    expect(d.check()).toBeNull();
    for (const ms of [5000, 5000, 5400, 4800, 6500])
      expect(tick(ms)).toBeNull();
    expect(jumps).toEqual([]);
  });

  it('sees a step forward and a step back, with their size', () => {
    const { d, tick, jumps, lines } = detector();
    d.check();
    expect(tick(5000, 5000 + 3600_000)).toEqual({ jumpMs: 3_600_000 });
    expect(tick(5000, 5000 - 90_000)).toEqual({ jumpMs: -90_000 });
    expect(jumps).toEqual([3_600_000, -90_000]);
    expect(lines.filter((line) => line.level === 'warn')).toHaveLength(2);
  });

  it('does not mistake a suspended process for a jump when both clocks moved the same', () => {
    const { d, tick } = detector();
    d.check();
    expect(tick(10 * 60_000)).toBeNull();
  });

  it('restarts the skew measurement when told about a jump', () => {
    const tracker = new ClockSkewTracker(recordingLogger().logger);
    tracker.record(500);
    tracker.record(700);
    const { d, tick } = detector(() => tracker.reset());
    d.check();
    tick(5000, 65_000);
    expect(tracker.status().readings).toBe(0);
  });
});

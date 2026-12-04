import { DEFAULT_AGENT_CONFIG } from '@smd/api-contracts';
import type { AgentConfig } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';
import type { Collector, CollectorGroup } from '../collectors/types.js';
import { ok } from '../collectors/types.js';
import { Agent } from '../lifecycle/agent.js';
import type { LogFields, LogLevel, Logger } from '../logging/types.js';
import {
  createCollectorTasks,
  intervalSecondsFor,
  type GroupResult,
} from './collector-tasks.js';
import { Scheduler } from './scheduler.js';
import type {
  ScheduledTask,
  SchedulerClock,
  TaskContext,
} from './scheduler.js';

/** A clock the test moves by hand: wall and monotonic time are separate, so jumps and stalls are exact. */
class FakeClock implements SchedulerClock {
  wall = Date.parse('2026-12-04T10:00:00.000Z');
  mono = 0;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { at: number; callback: () => void }
  >();

  now() {
    return new Date(this.wall);
  }
  monotonicMs() {
    return this.mono;
  }
  setTimer(callback: () => void, delayMs: number) {
    const id = this.nextId++;
    this.timers.set(id, { at: this.mono + delayMs, callback });
    return id;
  }
  clearTimer(handle: unknown) {
    this.timers.delete(handle as number);
  }
  get timerCount() {
    return this.timers.size;
  }
  /** Moves time forward, firing every timer that falls due, in order. */
  async advance(ms: number) {
    // Real timers always yield to pending promises first; so does the fake one.
    await settle();
    const target = this.mono + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, timer] = due;
      this.timers.delete(id);
      this.wall += Math.max(0, timer.at - this.mono);
      this.mono = Math.max(this.mono, timer.at);
      timer.callback();
      await settle();
    }
    this.wall += target - this.mono;
    this.mono = target;
  }
  /** The wall clock is changed (NTP step, manual change) while real time keeps its rhythm. */
  jumpWall(ms: number) {
    this.wall += ms;
  }
  /** Time passes with no timer firing (a suspended machine or a blocked event loop). */
  stall(ms: number) {
    this.mono += ms;
    this.wall += ms;
  }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function recordingLogger() {
  const lines: { level: LogLevel; message: string; fields?: LogFields }[] = [];
  const logger: Logger = {
    log: (level, _component, message, fields) =>
      lines.push({ level, message, ...(fields ? { fields } : {}) }),
  };
  return { logger, lines };
}

function countingTask(
  id: string,
  seconds: number | null,
  options: {
    run?: (context: TaskContext) => Promise<void>;
    immediately?: boolean;
  } = {},
) {
  const times: Date[] = [];
  let active = 0;
  let maxActive = 0;
  const task: ScheduledTask = {
    id,
    intervalMs: () => (seconds === null ? null : seconds * 1000),
    ...(options.immediately === undefined
      ? {}
      : { runImmediately: options.immediately }),
    async run(context) {
      times.push(context.sampleTime);
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await options.run?.(context);
      } finally {
        active -= 1;
      }
    },
  };
  return { task, times, maxActive: () => maxActive };
}

describe('cadence (AC1)', () => {
  it('produces 30 CPU/RAM samples in 60 seconds at the default 2 s (within 1)', async () => {
    const clock = new FakeClock();
    const { logger } = recordingLogger();
    const scheduler = new Scheduler({ logger, clock });
    const cpu = countingTask('cpu', 2);
    scheduler.add(cpu.task);
    scheduler.start();
    await clock.advance(60_000);
    expect(Math.abs(cpu.times.length - 30)).toBeLessThanOrEqual(1);
  });

  it('runs each group on its own interval', async () => {
    const clock = new FakeClock();
    const scheduler = new Scheduler({
      logger: recordingLogger().logger,
      clock,
    });
    const tasks = {
      fast: countingTask('fast', 2),
      slow: countingTask('slow', 5),
      top: countingTask('top', 5),
      devices: countingTask('devices', 30),
      inventory: countingTask('inventory', 30),
    };
    for (const { task } of Object.values(tasks)) scheduler.add(task);
    scheduler.start();
    await clock.advance(60_000);
    expect(tasks.fast.times.length).toBe(31);
    expect(tasks.slow.times.length).toBe(13);
    expect(tasks.top.times.length).toBe(13);
    expect(tasks.devices.times.length).toBe(3);
    expect(tasks.inventory.times.length).toBe(3);
  });

  it('runs a once-only task a single time and can delay the first run', async () => {
    const clock = new FakeClock();
    const scheduler = new Scheduler({
      logger: recordingLogger().logger,
      clock,
    });
    const once = countingTask('system', null);
    const delayed = countingTask('delayed', 10, { immediately: false });
    scheduler.add(once.task);
    scheduler.add(delayed.task);
    scheduler.start();
    expect(once.times.length).toBe(1);
    expect(delayed.times.length).toBe(0);
    await clock.advance(60_000);
    expect(once.times.length).toBe(1);
    expect(delayed.times.length).toBe(6);
  });

  it('stamps every run with the UTC wall clock reading at the start of the run', async () => {
    const clock = new FakeClock();
    const scheduler = new Scheduler({
      logger: recordingLogger().logger,
      clock,
    });
    const cpu = countingTask('cpu', 2);
    scheduler.add(cpu.task);
    scheduler.start();
    await clock.advance(6000);
    expect(cpu.times.map((time) => time.toISOString())).toEqual([
      '2026-12-04T10:00:00.000Z',
      '2026-12-04T10:00:02.000Z',
      '2026-12-04T10:00:04.000Z',
      '2026-12-04T10:00:06.000Z',
    ]);
  });
});

describe('overlap guard (AC2)', () => {
  it('skips and logs a run while the previous one is still going, never running in parallel', async () => {
    const clock = new FakeClock();
    const { logger, lines } = recordingLogger();
    const scheduler = new Scheduler({ logger, clock });
    const slow = countingTask('slow-collector', 2, {
      run: () => new Promise((resolve) => setTimeout(resolve, 0)),
    });
    // The run is held open by hand.
    let release: () => void = () => undefined;
    const held = countingTask('held', 2, {
      run: () => new Promise<void>((resolve) => (release = resolve)),
    });
    scheduler.add(held.task);
    scheduler.add(slow.task);
    scheduler.start();
    await clock.advance(7000); // ticks at 2, 4 and 6 arrive while the first run is open
    expect(held.times.length).toBe(1);
    expect(held.maxActive()).toBe(1);
    const skips = lines.filter((line) =>
      line.message.includes('still running'),
    );
    expect(skips).toHaveLength(3);
    expect(skips.at(-1)?.fields).toMatchObject({
      task: 'held',
      skipped_runs: 3,
    });
    release();
    await settle();
    await clock.advance(2000);
    expect(held.times.length).toBe(2);
    expect(held.maxActive()).toBe(1);
  });
});

describe('clock changes (AC3)', () => {
  it.each([
    ['forward', 3_600_000],
    ['backward', -3_600_000],
  ])(
    'stamps the new clock reading and warns on a jump %s',
    async (direction, jump) => {
      const clock = new FakeClock();
      const { logger, lines } = recordingLogger();
      const scheduler = new Scheduler({ logger, clock });
      const cpu = countingTask('cpu', 2);
      scheduler.add(cpu.task);
      scheduler.start();
      await clock.advance(2000);
      clock.jumpWall(jump);
      const expected = new Date(clock.wall + 2000).toISOString();
      await clock.advance(2000);
      expect(cpu.times.at(-1)?.toISOString()).toBe(expected);
      const warning = lines.find((line) =>
        line.message.includes('clock changed'),
      );
      expect(warning?.level).toBe('warn');
      expect(warning?.fields).toMatchObject({ direction, jump_ms: jump });
      // The rhythm is unaffected: the next run is still two seconds later.
      const before = cpu.times.length;
      await clock.advance(4000);
      expect(cpu.times.length - before).toBe(2);
    },
  );

  it('does not warn about ordinary timer jitter', async () => {
    const clock = new FakeClock();
    const { logger, lines } = recordingLogger();
    const scheduler = new Scheduler({ logger, clock });
    scheduler.add(countingTask('cpu', 2).task);
    scheduler.start();
    clock.jumpWall(400);
    await clock.advance(10_000);
    expect(
      lines.filter((line) => line.message.includes('clock changed')),
    ).toHaveLength(0);
  });
});

describe('independent timers (AC4)', () => {
  it('keeps sampling CPU/RAM while a GPU collector is stuck for more than 5 s', async () => {
    const clock = new FakeClock();
    const scheduler = new Scheduler({
      logger: recordingLogger().logger,
      clock,
    });
    const cpu = countingTask('cpu', 2);
    const gpu = countingTask('gpu', 5, {
      run: () => new Promise<void>(() => undefined),
    });
    scheduler.add(cpu.task);
    scheduler.add(gpu.task);
    scheduler.start();
    await clock.advance(30_000);
    expect(cpu.times.length).toBe(16);
    expect(gpu.times.length).toBe(1);
  });

  it('keeps running after a task throws, and logs it', async () => {
    const clock = new FakeClock();
    const { logger, lines } = recordingLogger();
    const scheduler = new Scheduler({ logger, clock });
    const bad = countingTask('bad', 2, {
      run: () => Promise.reject(new Error('boom')),
    });
    scheduler.add(bad.task);
    scheduler.start();
    await clock.advance(6000);
    expect(bad.times.length).toBe(4);
    expect(lines.filter((line) => line.level === 'error')).toHaveLength(4);
  });

  it('skips missed runs after a long stall instead of replaying them as a burst', async () => {
    const clock = new FakeClock();
    const { logger, lines } = recordingLogger();
    const scheduler = new Scheduler({ logger, clock });
    const cpu = countingTask('cpu', 2);
    scheduler.add(cpu.task);
    scheduler.start();
    clock.stall(61_000); // a suspended machine
    await clock.advance(2000);
    // One run after the stall, not thirty.
    expect(cpu.times.length).toBeLessThanOrEqual(3);
    expect(
      lines.some((line) => line.message.includes('skipped missed runs')),
    ).toBe(true);
  });
});

describe('interval changes (AC5)', () => {
  it('applies a new interval from the next cycle without a restart', async () => {
    const clock = new FakeClock();
    const scheduler = new Scheduler({
      logger: recordingLogger().logger,
      clock,
    });
    let seconds = 2;
    const cpu: ScheduledTask & { times: Date[] } = {
      id: 'cpu',
      times: [],
      intervalMs: () => seconds * 1000,
      run(context) {
        this.times.push(context.sampleTime);
        return Promise.resolve();
      },
    };
    scheduler.add(cpu);
    scheduler.start();
    await clock.advance(4000); // runs at 0, 2, 4
    seconds = 10;
    await clock.advance(2000); // the run at 6 was already scheduled with the old interval
    await clock.advance(20_000);
    const gaps = cpu.times
      .slice(1)
      .map(
        (time, i) => (time.getTime() - (cpu.times[i]?.getTime() ?? 0)) / 1000,
      );
    expect(gaps).toEqual([2, 2, 2, 10, 10]);
  });

  it('refreshIntervals applies it immediately, from the last run', async () => {
    const clock = new FakeClock();
    const scheduler = new Scheduler({
      logger: recordingLogger().logger,
      clock,
    });
    let seconds = 30;
    const task: ScheduledTask = {
      id: 'cpu',
      intervalMs: () => seconds * 1000,
      run: () => Promise.resolve(),
    };
    const runs: number[] = [];
    const watched: ScheduledTask = {
      ...task,
      run: () => (runs.push(clock.mono), Promise.resolve()),
    };
    scheduler.add(watched);
    scheduler.start(); // run at 0, next due at 30 s
    await clock.advance(5000);
    seconds = 10;
    scheduler.refreshIntervals(); // next due at 0 + 10 s
    await clock.advance(6000);
    expect(runs).toEqual([0, 10_000]);
  });
});

describe('shutdown (AC6)', () => {
  it('cancels pending runs and leaves no timer active', async () => {
    const clock = new FakeClock();
    const scheduler = new Scheduler({
      logger: recordingLogger().logger,
      clock,
    });
    const cpu = countingTask('cpu', 2);
    const slow = countingTask('slow', 5);
    scheduler.add(cpu.task);
    scheduler.add(slow.task);
    scheduler.start();
    await clock.advance(5000);
    expect(clock.timerCount).toBeGreaterThan(0);
    scheduler.stop();
    expect(clock.timerCount).toBe(0);
    const runs = cpu.times.length;
    await clock.advance(60_000);
    expect(cpu.times.length).toBe(runs);
    scheduler.stop(); // safe twice
  });

  it('aborts the signal of a run in flight', async () => {
    const clock = new FakeClock();
    const scheduler = new Scheduler({
      logger: recordingLogger().logger,
      clock,
    });
    let signal: AbortSignal | undefined;
    scheduler.add(
      countingTask('x', 2, {
        run: (context) => (
          (signal = context.signal),
          new Promise<void>(() => undefined)
        ),
      }).task,
    );
    scheduler.start();
    expect(signal?.aborted).toBe(false);
    scheduler.stop();
    expect(signal?.aborted).toBe(true);
  });

  it('rejects adding tasks after start and duplicate ids', () => {
    const scheduler = new Scheduler({
      logger: recordingLogger().logger,
      clock: new FakeClock(),
    });
    scheduler.add(countingTask('a', 2).task);
    expect(() => scheduler.add(countingTask('a', 2).task)).toThrow(/Duplicate/);
    scheduler.start();
    expect(() => scheduler.add(countingTask('b', 2).task)).toThrow(
      /before start/,
    );
  });
});

describe('collector tasks', () => {
  const collector = (
    id: string,
    group: CollectorGroup,
    value: number,
  ): Collector => ({
    id,
    group,
    collect: () => Promise.resolve(ok(value)),
  });
  const timers = (clock: FakeClock) => ({
    setTimer: (cb: () => void, ms: number) => clock.setTimer(cb, ms),
    clearTimer: (handle: unknown) => clock.clearTimer(handle),
  });

  it('maps every group to its configured interval', () => {
    const intervals = DEFAULT_AGENT_CONFIG.intervals_s;
    expect(intervalSecondsFor('fast', intervals)).toBe(2);
    expect(intervalSecondsFor('slow', intervals)).toBe(5);
    expect(intervalSecondsFor('devices', intervals)).toBe(30);
    expect(intervalSecondsFor('top_processes', intervals)).toBe(5);
    expect(intervalSecondsFor('inventory', intervals)).toBe(30);
    expect(intervalSecondsFor('system', intervals)).toBeNull();
  });

  it('runs a group together with one sample time, and picks up a replaced configuration', async () => {
    const clock = new FakeClock();
    const { logger } = recordingLogger();
    const agent = new Agent(
      {
        platform: 'linux',
        collectors: [
          collector('linux.cpu', 'fast', 1),
          collector('linux.memory', 'fast', 3),
          collector('linux.system', 'system', 2),
        ],
      },
      logger,
    );
    let config: AgentConfig = DEFAULT_AGENT_CONFIG;
    const results: GroupResult[] = [];
    const scheduler = new Scheduler({ logger, clock });
    for (const task of createCollectorTasks(
      agent,
      () => config,
      (result) => results.push(result),
      timers(clock),
    )) {
      scheduler.add(task);
    }
    scheduler.start();
    await clock.advance(4000);
    const fast = results.filter((r) => r.group === 'fast');
    expect(fast).toHaveLength(3);
    expect([...(fast[0]?.results.keys() ?? [])]).toEqual([
      'linux.cpu',
      'linux.memory',
    ]);
    expect(results.filter((r) => r.group === 'system')).toHaveLength(1);
    expect(fast[0]?.sampleTime.toISOString()).toBe('2026-12-04T10:00:00.000Z');
    config = { ...config, intervals_s: { ...config.intervals_s, cpu_mem: 10 } };
    scheduler.refreshIntervals();
    await clock.advance(60_000);
    expect(
      results.filter((r) => r.group === 'fast').length,
    ).toBeLessThanOrEqual(10);
  });

  it('times out a stuck collector without delaying the others, and does not start it again', async () => {
    const clock = new FakeClock();
    const { logger } = recordingLogger();
    let starts = 0;
    const stuck: Collector = {
      id: 'nvidia.gpu',
      group: 'slow',
      collect: () => {
        starts += 1;
        return new Promise(() => undefined);
      },
    };
    const agent = new Agent(
      {
        platform: 'linux',
        collectors: [collector('linux.net', 'slow', 1), stuck],
      },
      logger,
    );
    const results: GroupResult[] = [];
    const scheduler = new Scheduler({ logger, clock });
    for (const task of createCollectorTasks(
      agent,
      () => DEFAULT_AGENT_CONFIG,
      (r) => results.push(r),
      timers(clock),
    )) {
      scheduler.add(task);
    }
    scheduler.start();
    await clock.advance(30_000);
    expect(results.length).toBeGreaterThanOrEqual(3);
    for (const result of results) {
      expect(result.results.get('linux.net')).toEqual(ok(1));
      expect(result.results.get('nvidia.gpu')).toMatchObject({
        status: 'unavailable',
        reason: 'error',
      });
    }
    expect(starts).toBe(1);
    scheduler.stop();
  });

  it('delivers nothing after shutdown', async () => {
    const clock = new FakeClock();
    const { logger } = recordingLogger();
    let release: () => void = () => undefined;
    const slow: Collector = {
      id: 'linux.slow',
      group: 'slow',
      collect: () => new Promise((resolve) => (release = () => resolve(ok(1)))),
    };
    const agent = new Agent({ platform: 'linux', collectors: [slow] }, logger);
    const results: GroupResult[] = [];
    const scheduler = new Scheduler({ logger, clock });
    for (const task of createCollectorTasks(
      agent,
      () => DEFAULT_AGENT_CONFIG,
      (r) => results.push(r),
      timers(clock),
    )) {
      scheduler.add(task);
    }
    scheduler.start();
    scheduler.stop();
    release();
    await settle();
    expect(results).toEqual([]);
  });
});

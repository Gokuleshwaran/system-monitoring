import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { msUntilNextTick, startScheduler } from './scheduler.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

describe('msUntilNextTick', () => {
  it('waits until the next 15 s boundary', () => {
    expect(msUntilNextTick(1000)).toBe(14_000);
    expect(msUntilNextTick(14_999)).toBe(1);
  });
  it('waits a full period when exactly on a tick', () => {
    expect(msUntilNextTick(30_000)).toBe(15_000);
  });
});

describe('scheduler', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('runs once per tick', async () => {
    const run = vi.fn(async () => undefined);
    const s = startScheduler({ run, logger, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(run).toHaveBeenCalledTimes(2);
    await s.stop();
  });
  it('never runs two cycles at once: a tick during a running cycle is skipped', async () => {
    let release: () => void = () => undefined;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const s = startScheduler({ run, logger, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await s.stop();
  });
  it('survives a failed cycle and logs it', async () => {
    const error = vi.fn();
    const run = vi.fn(async () => {
      throw new Error('boom');
    });
    const s = startScheduler({
      run,
      logger: { info: vi.fn(), warn: vi.fn(), error } as never,
      now: () => Date.now(),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalled();
    await s.stop();
  });
  it('stops: no further cycles after stop', async () => {
    const run = vi.fn(async () => undefined);
    const s = startScheduler({ run, logger, now: () => Date.now() });
    await s.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).not.toHaveBeenCalled();
  });
});

// The collection scheduler (E4-5): an independent timer per task, so a slow metric never delays a fast one.
//  - A task never overlaps with itself: if it is still running when it is due again, that run is skipped and logged.
//  - The sample time is the UTC wall-clock reading when the run starts (never the send time). Cadence uses a
//    monotonic clock, so a wall-clock jump changes the stamps but not the rhythm, and it is logged.
//  - After a long stall (a suspended machine) missed runs are skipped, never replayed as a burst.
//  - Intervals are read when the next run is scheduled, so a new configuration applies without a restart.
//  - `stop()` clears every timer and aborts runs in flight.
import type { Logger } from '../logging/types.js';

export interface SchedulerClock {
  /** Wall clock, used for sample times. */
  now(): Date;
  /** Monotonic milliseconds, used for cadence. */
  monotonicMs(): number;
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

export const systemClock: SchedulerClock = {
  now: () => new Date(),
  monotonicMs: () => performance.now(),
  setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface TaskContext {
  /** When this run started, as a UTC clock reading. */
  readonly sampleTime: Date;
  /** Monotonic milliseconds at the start of the run: for rates, immune to wall-clock steps. */
  readonly monotonicMs: number;
  /** Aborted on shutdown: a run that finishes afterwards must not deliver its result. */
  readonly signal: AbortSignal;
}

export interface ScheduledTask {
  readonly id: string;
  /** Milliseconds between runs, read at every cycle. `null` runs the task once. */
  intervalMs(): number | null;
  /** Run at start (default) or after the first interval. */
  readonly runImmediately?: boolean;
  run(context: TaskContext): Promise<void>;
}

/** A wall-clock change larger than this (against the monotonic clock) is reported as a clock change. */
export const CLOCK_TOLERANCE_MS = 1000;

interface Entry {
  readonly task: ScheduledTask;
  timer: unknown;
  running: boolean;
  /** Monotonic time the next run is due. */
  dueAt: number;
  lastFiredAt: number;
  skippedRuns: number;
}

export interface SchedulerOptions {
  readonly logger: Logger;
  readonly clock?: SchedulerClock;
}

export class Scheduler {
  private readonly entries = new Map<string, Entry>();
  private readonly clock: SchedulerClock;
  private readonly logger: Logger;
  private readonly abort = new AbortController();
  private started = false;
  private stopped = false;
  private lastWall = 0;
  private lastMono = 0;

  constructor(options: SchedulerOptions) {
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger;
  }

  add(task: ScheduledTask): void {
    if (this.started) throw new Error('Tasks must be added before start()');
    if (this.entries.has(task.id)) throw new Error(`Duplicate task ${task.id}`);
    this.entries.set(task.id, {
      task,
      timer: undefined,
      running: false,
      dueAt: 0,
      lastFiredAt: 0,
      skippedRuns: 0,
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.lastWall = this.clock.now().getTime();
    this.lastMono = this.clock.monotonicMs();
    for (const entry of this.entries.values()) {
      const now = this.clock.monotonicMs();
      entry.dueAt = now;
      entry.lastFiredAt = now;
      if (entry.task.runImmediately === false) {
        this.scheduleNext(entry, now);
      } else {
        this.fire(entry);
      }
    }
  }

  /** Cancels every timer and aborts runs in flight. Safe to call more than once. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort();
    for (const entry of this.entries.values()) {
      if (entry.timer !== undefined) this.clock.clearTimer(entry.timer);
      entry.timer = undefined;
    }
  }

  /** Re-reads every task's interval now: the next run is due one new interval after the last run started. */
  refreshIntervals(): void {
    if (!this.started || this.stopped) return;
    for (const entry of this.entries.values()) {
      if (entry.timer !== undefined) this.clock.clearTimer(entry.timer);
      entry.timer = undefined;
      entry.dueAt = entry.lastFiredAt;
      this.scheduleNext(entry, this.clock.monotonicMs());
    }
  }

  private scheduleNext(entry: Entry, now: number): void {
    const interval = entry.task.intervalMs();
    if (interval === null || !(interval > 0)) return;
    entry.dueAt += interval;
    if (entry.dueAt <= now) {
      // Late (the process was stalled): skip the missed runs instead of replaying them.
      const missed = Math.floor((now - entry.dueAt) / interval) + 1;
      entry.dueAt += missed * interval;
      this.logger.log(
        'warn',
        'scheduler',
        `Task ${entry.task.id} fell behind; skipped missed runs`,
        {
          task: entry.task.id,
          missed_runs: missed,
        },
      );
    }
    entry.timer = this.clock.setTimer(
      () => this.fire(entry),
      Math.max(0, entry.dueAt - now),
    );
  }

  private checkClock(): void {
    const wall = this.clock.now().getTime();
    const mono = this.clock.monotonicMs();
    const drift = wall - this.lastWall - (mono - this.lastMono);
    this.lastWall = wall;
    this.lastMono = mono;
    if (Math.abs(drift) > CLOCK_TOLERANCE_MS) {
      this.logger.log(
        'warn',
        'scheduler',
        'The system clock changed; sample times follow the new clock',
        {
          direction: drift > 0 ? 'forward' : 'backward',
          jump_ms: Math.round(drift),
        },
      );
    }
  }

  private fire(entry: Entry): void {
    if (this.stopped) return;
    entry.timer = undefined;
    const now = this.clock.monotonicMs();
    entry.lastFiredAt = now;
    // Schedule the next run first, so the rhythm does not depend on how long this run takes.
    this.scheduleNext(entry, now);
    if (entry.running) {
      entry.skippedRuns += 1;
      this.logger.log(
        'warn',
        'scheduler',
        `Task ${entry.task.id} is still running; skipping this run`,
        {
          task: entry.task.id,
          skipped_runs: entry.skippedRuns,
        },
      );
      return;
    }
    this.checkClock();
    const sampleTime = this.clock.now();
    const monotonicMs = this.clock.monotonicMs();
    entry.running = true;
    void entry.task
      .run({ sampleTime, monotonicMs, signal: this.abort.signal })
      .catch((error: unknown) => {
        this.logger.log('error', 'scheduler', `Task ${entry.task.id} failed`, {
          task: entry.task.id,
          error: error instanceof Error ? error.message : 'unknown error',
        });
      })
      .finally(() => {
        entry.running = false;
      });
  }
}

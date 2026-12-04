// The delivery loop (E5-5, E5-6): every batch interval it drains the three streams oldest first, one request at
// a time (bounded concurrency), with a minimum gap between requests while it works through a backlog so that a
// recovering agent cannot flood the API. A failure starts an exponential, jittered, capped backoff; a success
// resets it; a revoked credential stops sending until `resume()` (the queue keeps collecting, bounded by the
// overflow policy). Nothing here owns the network or the clock: both are injected.
import type { Logger } from '../logging/types.js';
import type { BatchStream } from '../queue/index.js';
import type { Backoff } from './backoff.js';
import type { Deliverer, RetryOutcome } from './deliverer.js';

export const STREAMS: readonly BatchStream[] = ['metrics', 'top', 'inventory'];
/** The shortest pause between two requests while draining a backlog (at most 4 requests a second). */
export const DEFAULT_MIN_GAP_MS = 250;
/** Batches sent per stream in one cycle, so one stream's backlog cannot starve the others. */
export const DEFAULT_MAX_BATCHES_PER_CYCLE = 20;

export type LoopState = 'running' | 'paused' | 'revoked' | 'stopped';

export type CycleResult =
  | { readonly kind: 'idle'; readonly sent: number }
  | { readonly kind: 'more'; readonly sent: number }
  | { readonly kind: 'waiting'; readonly delayMs: number }
  | {
      readonly kind: 'backoff';
      readonly delayMs: number;
      readonly reason: string;
      readonly sent: number;
    }
  | {
      readonly kind: 'paused';
      readonly reason: string;
      readonly delayMs: number;
      readonly sent: number;
    }
  | { readonly kind: 'revoked' }
  | { readonly kind: 'no_ip' }
  | { readonly kind: 'stopped' };

export interface DeliveryLoopDeps {
  readonly deliverer: Deliverer;
  readonly backoff: Backoff;
  readonly logger: Logger;
  /** Called when the API says the IP claim does not match (`agent_ip_mismatch`): the heartbeat re-associates. */
  readonly onIpMismatch?: () => Promise<void>;
  /** Housekeeping that runs every tick even while delivery is backing off (overflow enforcement, E5-7). */
  readonly maintenance?: () => void;
  readonly batchIntervalMs: () => number;
  readonly minGapMs?: number;
  readonly maxBatchesPerCycle?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class DeliveryLoop {
  private state: LoopState = 'running';
  private pausedReason: string | null = null;
  private nextAttemptAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<unknown> = Promise.resolve();
  private consecutiveIpMismatches = 0;
  private readonly minGapMs: number;
  private readonly maxBatches: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: DeliveryLoopDeps) {
    this.minGapMs = deps.minGapMs ?? DEFAULT_MIN_GAP_MS;
    this.maxBatches = deps.maxBatchesPerCycle ?? DEFAULT_MAX_BATCHES_PER_CYCLE;
    this.sleep = deps.sleep ?? realSleep;
    this.now = deps.now ?? Date.now;
  }

  get status(): {
    state: LoopState;
    pausedReason: string | null;
    nextAttemptAt: number;
    failures: number;
  } {
    return {
      state: this.state,
      pausedReason: this.pausedReason,
      nextAttemptAt: this.nextAttemptAt,
      failures: this.deps.backoff.failures,
    };
  }

  /** After a revoked credential is replaced (re-enrollment, E6): sending starts again at once. */
  resume(): void {
    if (this.state === 'stopped') return;
    this.state = 'running';
    this.pausedReason = null;
    this.nextAttemptAt = 0;
    this.deps.backoff.reset();
  }

  /** Runs one cycle: delivers what is pending, oldest first, within the budget. Never throws. */
  async runCycle(): Promise<CycleResult> {
    if (this.state === 'stopped') return { kind: 'stopped' };
    if (this.state === 'revoked') return { kind: 'revoked' };
    const now = this.now();
    if (now < this.nextAttemptAt) {
      return { kind: 'waiting', delayMs: this.nextAttemptAt - now };
    }

    let sent = 0;
    let more = false;
    for (const stream of STREAMS) {
      for (let count = 0; ; count += 1) {
        if (count >= this.maxBatches) {
          more = true;
          break;
        }
        if (this.isStopped()) return { kind: 'stopped' };
        const step = await this.deps.deliverer.deliverOnce(stream);
        switch (step.kind) {
          case 'idle':
            break;
          case 'no_ip':
            return { kind: 'no_ip' };
          case 'acknowledged':
            sent += 1;
            this.deps.backoff.reset();
            this.consecutiveIpMismatches = 0;
            if (this.state === 'paused') this.leavePause();
            await this.sleep(this.minGapMs);
            continue;
          case 'rejected':
            sent += 1;
            continue;
          case 'retry':
            return this.afterRetry(step.outcome, sent);
          case 'paused':
            return this.pause(step.reason, sent);
          case 'revoked':
            this.state = 'revoked';
            this.deps.logger.log(
              'error',
              'delivery',
              'The credential was revoked; sending has stopped',
              {},
            );
            return { kind: 'revoked' };
        }
        break; // idle: next stream
      }
    }
    return more ? { kind: 'more', sent } : { kind: 'idle', sent };
  }

  /** `stop()` can run while a request is awaited, so the state is read afresh, not narrowed. */
  private isStopped(): boolean {
    return this.state === 'stopped';
  }

  private async afterRetry(
    outcome: RetryOutcome,
    sent: number,
  ): Promise<CycleResult> {
    if (outcome.reason === 'ip_mismatch') {
      this.consecutiveIpMismatches += 1;
      try {
        await this.deps.onIpMismatch?.();
      } catch {
        // A failing heartbeat is handled by the heartbeat sender; the retry below still applies.
      }
      // The first mismatch is answered by the heartbeat alone; a repeated one is a real problem: back off.
      if (this.consecutiveIpMismatches === 1) {
        this.nextAttemptAt = 0;
        return { kind: 'backoff', delayMs: 0, reason: 'ip_mismatch', sent };
      }
    }
    const delayMs = this.deps.backoff.next(outcome.retryAfterMs);
    this.nextAttemptAt = this.now() + delayMs;
    this.deps.logger.log('warn', 'delivery', 'Delivery failed; backing off', {
      reason: outcome.reason,
      status: outcome.status,
      code: outcome.code,
      delay_ms: delayMs,
      consecutive_failures: this.deps.backoff.failures,
    });
    return { kind: 'backoff', delayMs, reason: outcome.reason, sent };
  }

  private pause(reason: string, sent: number): CycleResult {
    const delayMs = this.deps.backoff.next();
    this.nextAttemptAt = this.now() + delayMs;
    if (this.state !== 'paused' || this.pausedReason !== reason) {
      this.deps.logger.log(
        'warn',
        'delivery',
        'Sending is paused until the problem is fixed',
        { reason },
      );
    }
    this.state = 'paused';
    this.pausedReason = reason;
    return { kind: 'paused', reason, delayMs, sent };
  }

  private leavePause(): void {
    this.deps.logger.log('info', 'delivery', 'Sending resumed', {});
    this.state = 'running';
    this.pausedReason = null;
  }

  /** Starts ticking every batch interval: maintenance first, then a delivery cycle. */
  start(): void {
    if (this.timer !== undefined || this.state === 'stopped') return;
    const tick = (): void => {
      this.current = this.runTick().finally(() => {
        if (this.state !== 'stopped') this.schedule(tick);
      });
    };
    this.schedule(tick);
  }

  private schedule(tick: () => void): void {
    this.timer = setTimeout(tick, this.deps.batchIntervalMs());
    this.timer.unref();
  }

  private async runTick(): Promise<void> {
    try {
      this.deps.maintenance?.();
      await this.runCycle();
    } catch (error) {
      this.deps.logger.log(
        'error',
        'delivery',
        'A delivery cycle failed unexpectedly',
        {
          error: error instanceof Error ? error.message : 'unknown error',
        },
      );
    }
  }

  /** The credential was revoked (reported by the heartbeat too): stop sending until `resume()`. */
  revoke(): void {
    if (this.state === 'stopped' || this.state === 'revoked') return;
    this.state = 'revoked';
    this.deps.logger.log(
      'error',
      'delivery',
      'The credential was revoked; sending has stopped',
      {},
    );
  }

  /**
   * Stops ticking and lets the request in flight finish. When it has not finished after `deadlineMs`,
   * `abandon` is called (it aborts the request); the batch stays queued and is sent again at the next start.
   */
  async stop(
    options: { deadlineMs?: number; abandon?: () => void } = {},
  ): Promise<void> {
    this.state = 'stopped';
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const deadline = options.deadlineMs;
    if (deadline === undefined) {
      await this.current;
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), deadline);
    });
    const outcome = await Promise.race([
      this.current.then(() => 'done' as const),
      expired,
    ]);
    clearTimeout(timer);
    if (outcome === 'late') {
      options.abandon?.();
      await this.current;
    }
  }
}

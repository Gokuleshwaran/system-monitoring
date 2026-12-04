// Clock skew and clock jumps (E5-9, CLAUDE.md section 7). The agent NEVER rewrites a sample's timestamp: the
// time it collected the sample is the time it sends. What it does instead is measure how far its clock is from
// the server's (from every heartbeat answer, with network latency cancelled to first order), flag a skew that
// matters, and notice when its own clock jumps. The API rejects a batch with a sample more than 5 minutes
// after its own time (docs/api/contracts.md 2.9); a host whose clock is that far ahead would lose every batch,
// so that state is flagged loudly and early.
//
// Sign: `skewMs` = server time minus agent time. Positive means the agent clock is BEHIND, negative AHEAD.
import { MAX_SAMPLE_FUTURE_SECONDS } from './limits.js';
import type { Logger } from '../logging/types.js';

/** A skew of this size or more is worth a warning (the host clock is drifting; NTP is probably off). */
export const SKEW_WARN_MS = 60_000;
/** An agent clock this far ahead is about to have its batches rejected (limit 5 minutes, 30 s of margin). */
export const SKEW_REJECT_RISK_MS = MAX_SAMPLE_FUTURE_SECONDS * 1000 - 30_000;
/** Heartbeat readings kept for the median: one bad round trip cannot move the estimate. */
const WINDOW = 5;

export type SkewLevel = 'ok' | 'warn' | 'batches_at_risk';

export interface SkewStatus {
  /** The median of the recent readings, or null before the first one. */
  readonly offsetMs: number | null;
  readonly level: SkewLevel;
  readonly readings: number;
}

export function classifySkew(offsetMs: number): SkewLevel {
  if (-offsetMs >= SKEW_REJECT_RISK_MS) return 'batches_at_risk';
  return Math.abs(offsetMs) >= SKEW_WARN_MS ? 'warn' : 'ok';
}

export class ClockSkewTracker {
  private readonly recent: number[] = [];
  private level: SkewLevel = 'ok';

  constructor(private readonly logger: Logger) {}

  /** Records one heartbeat reading (milliseconds, server minus agent). A null reading is ignored. */
  record(skewMs: number | null): SkewStatus {
    if (skewMs !== null && Number.isFinite(skewMs)) {
      this.recent.push(skewMs);
      if (this.recent.length > WINDOW) this.recent.shift();
      this.transition();
    }
    return this.status();
  }

  /** After a clock jump the old readings no longer describe the clock: start measuring again. */
  reset(): void {
    this.recent.length = 0;
  }

  status(): SkewStatus {
    return {
      offsetMs: median(this.recent),
      level: this.level,
      readings: this.recent.length,
    };
  }

  private transition(): void {
    const offset = median(this.recent);
    if (offset === null) return;
    const next = classifySkew(offset);
    if (next === this.level) return;
    const seconds = Math.round(offset / 1000);
    if (next === 'ok') {
      this.logger.log(
        'info',
        'clock',
        'The agent clock is back within the normal range',
        { skew_s: seconds },
      );
    } else if (next === 'warn') {
      this.logger.log(
        'warn',
        'clock',
        'The agent clock differs from the server clock',
        {
          skew_s: seconds,
          behind: seconds > 0,
        },
      );
    } else {
      this.logger.log(
        'error',
        'clock',
        'The agent clock is far ahead of the server clock: the API will reject its batches until it is corrected',
        { skew_s: seconds },
      );
    }
    this.level = next;
  }
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

export interface ClockJump {
  /** How far the wall clock moved beyond the time that really passed; positive is forward. */
  readonly jumpMs: number;
}

/**
 * Detects a change of the wall clock (an NTP step, a manual change, a VM resume): between two checks the wall
 * clock and the monotonic clock must advance by the same amount. Checked on every maintenance tick.
 */
export class ClockJumpDetector {
  private lastWall: number | null = null;
  private lastMonotonic = 0;

  constructor(
    private readonly logger: Logger,
    private readonly onJump: (jump: ClockJump) => void,
    private readonly wallMs: () => number = Date.now,
    private readonly monotonicMs: () => number = () => performance.now(),
    private readonly toleranceMs: number = 2000,
  ) {}

  check(): ClockJump | null {
    const wall = this.wallMs();
    const monotonic = this.monotonicMs();
    const previousWall = this.lastWall;
    const previousMonotonic = this.lastMonotonic;
    this.lastWall = wall;
    this.lastMonotonic = monotonic;
    if (previousWall === null) return null;
    const jumpMs = wall - previousWall - (monotonic - previousMonotonic);
    if (Math.abs(jumpMs) <= this.toleranceMs) return null;
    const jump = { jumpMs: Math.round(jumpMs) };
    this.logger.log(
      'warn',
      'clock',
      'The system clock jumped; sample times from now on follow the new clock',
      {
        jump_s: Math.round(jumpMs / 1000),
      },
    );
    this.onJump(jump);
    return jump;
  }
}

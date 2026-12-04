// Retry delays (E5-6, decision G): exponential, capped at 5 minutes, jittered so that many agents recovering
// from the same outage do not return in the same second, reset by a success, never shorter than a
// `Retry-After` the server sent.
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_CAP_MS = 5 * 60 * 1000;

/** The un-jittered delay after the nth consecutive failure (n >= 1): 1 s, 2 s, 4 s, ... capped. */
export function backoffCeilingMs(
  failures: number,
  baseMs: number = BACKOFF_BASE_MS,
  capMs: number = BACKOFF_CAP_MS,
): number {
  if (!Number.isInteger(failures) || failures < 1) {
    throw new RangeError('failures must be a positive integer');
  }
  // 2 ** 60 is far beyond the cap and still exact; larger counts are clamped before the multiplication.
  return Math.min(capMs, baseMs * 2 ** Math.min(failures - 1, 60));
}

export interface BackoffOptions {
  readonly baseMs?: number;
  readonly capMs?: number;
  /** Returns a number in [0, 1); injected for tests. */
  readonly random?: () => number;
}

export class Backoff {
  private consecutiveFailures = 0;
  private readonly baseMs: number;
  private readonly capMs: number;
  private readonly random: () => number;

  constructor(options: BackoffOptions = {}) {
    this.baseMs = options.baseMs ?? BACKOFF_BASE_MS;
    this.capMs = options.capMs ?? BACKOFF_CAP_MS;
    this.random = options.random ?? Math.random;
  }

  get failures(): number {
    return this.consecutiveFailures;
  }

  /**
   * Counts a failure and returns how long to wait: between 50% and 100% of the capped exponential delay,
   * and at least `retryAfterMs` when the server asked for more.
   */
  next(retryAfterMs?: number): number {
    this.consecutiveFailures += 1;
    const ceiling = backoffCeilingMs(
      this.consecutiveFailures,
      this.baseMs,
      this.capMs,
    );
    const jittered = Math.round(ceiling * (0.5 + this.random() * 0.5));
    return Math.max(jittered, retryAfterMs ?? 0);
  }

  /** A success ends the outage: the next failure starts again at the base delay. */
  reset(): void {
    this.consecutiveFailures = 0;
  }
}

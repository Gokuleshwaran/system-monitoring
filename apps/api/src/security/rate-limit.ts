// In-memory rate limiting (E6-10, docs/security/enrollment-credentials-design.md section 6). Release 1 runs one API
// instance, so process memory is enough; a second instance would need a shared store (not a decision made here).
// Memory is bounded: a limiter keeps at most `maxKeys` keys, dropping expired ones first and then the oldest, so a
// flood of distinct keys cannot grow the process without limit. The clock is injectable for tests.

export interface Clock {
  (): number;
}

const SECOND = 1000;

function seconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / SECOND));
}

interface WindowEntry {
  windowEnd: number;
  count: number;
  blockedUntil: number;
}

export interface WindowLimiterOptions {
  readonly limit: number;
  readonly windowMs: number;
  /** When the count reaches `limit`, refuse the key for this long (default: until the window ends). */
  readonly blockMs?: number;
  readonly maxKeys?: number;
  readonly now?: Clock;
}

export interface HitResult {
  readonly count: number;
  /** True when this hit is beyond the limit (`count > limit`). */
  readonly exceeded: boolean;
  /** How long to wait; 0 when not refused. */
  readonly retryAfterSeconds: number;
}

/** A fixed window counter per key, with an optional block period once the limit is reached. */
export class WindowLimiter {
  private readonly entries = new Map<string, WindowEntry>();
  private readonly now: Clock;
  private readonly maxKeys: number;

  constructor(private readonly options: WindowLimiterOptions) {
    this.now = options.now ?? Date.now;
    this.maxKeys = options.maxKeys ?? 50_000;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Counts one event for the key. */
  hit(key: string): HitResult {
    const now = this.now();
    let entry = this.entries.get(key);
    if (
      entry !== undefined &&
      now >= Math.max(entry.windowEnd, entry.blockedUntil)
    ) {
      this.entries.delete(key);
      entry = undefined;
    }
    if (entry === undefined) {
      this.makeRoom(now);
      entry = {
        windowEnd: now + this.options.windowMs,
        count: 0,
        blockedUntil: 0,
      };
      this.entries.set(key, entry);
    }
    entry.count += 1;
    if (entry.count >= this.options.limit && entry.blockedUntil <= now) {
      entry.blockedUntil =
        this.options.blockMs === undefined
          ? entry.windowEnd
          : now + this.options.blockMs;
    }
    const exceeded = entry.count > this.options.limit;
    return {
      count: entry.count,
      exceeded,
      retryAfterSeconds: exceeded
        ? seconds(Math.max(entry.blockedUntil, entry.windowEnd) - now)
        : 0,
    };
  }

  /** Seconds the key is still refused, or 0. Does not count anything. */
  blocked(key: string): number {
    const entry = this.entries.get(key);
    if (entry === undefined) return 0;
    const now = this.now();
    return entry.blockedUntil > now ? seconds(entry.blockedUntil - now) : 0;
  }

  reset(key: string): void {
    this.entries.delete(key);
  }

  private makeRoom(now: number): void {
    if (this.entries.size < this.maxKeys) return;
    for (const [key, entry] of this.entries) {
      if (now >= Math.max(entry.windowEnd, entry.blockedUntil)) {
        this.entries.delete(key);
      }
    }
    while (this.entries.size >= this.maxKeys) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }
}

export interface TokenBucketOptions {
  readonly ratePerSecond: number;
  readonly burst: number;
  readonly maxKeys?: number;
  readonly now?: Clock;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/** A token bucket per key: a sustained rate with a burst allowance. */
export class TokenBucket {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: Clock;
  private readonly maxKeys: number;

  constructor(private readonly options: TokenBucketOptions) {
    this.now = options.now ?? Date.now;
    this.maxKeys = options.maxKeys ?? 50_000;
  }

  get size(): number {
    return this.buckets.size;
  }

  /** Takes one token. `retryAfterSeconds` is 0 when allowed. */
  take(key: string): { allowed: boolean; retryAfterSeconds: number } {
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      if (this.buckets.size >= this.maxKeys) this.makeRoom(now);
      bucket = { tokens: this.options.burst, updatedAt: now };
      this.buckets.set(key, bucket);
    } else {
      const elapsed = (now - bucket.updatedAt) / SECOND;
      bucket.tokens = Math.min(
        this.options.burst,
        bucket.tokens + elapsed * this.options.ratePerSecond,
      );
      bucket.updatedAt = now;
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const missing = 1 - bucket.tokens;
    return {
      allowed: false,
      retryAfterSeconds: seconds(
        (missing / this.options.ratePerSecond) * SECOND,
      ),
    };
  }

  private makeRoom(now: number): void {
    // A bucket that has refilled completely holds no information: drop those first, then the oldest.
    for (const [key, bucket] of this.buckets) {
      const refilled =
        bucket.tokens +
          ((now - bucket.updatedAt) / SECOND) * this.options.ratePerSecond >=
        this.options.burst;
      if (refilled) this.buckets.delete(key);
    }
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next();
      if (oldest.done === true) break;
      this.buckets.delete(oldest.value);
    }
  }
}

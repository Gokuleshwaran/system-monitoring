// Turns cumulative counters into rates (E4-7). The first reading of a series has no rate (null, never 0); a
// counter that goes down (a reset or wrap) gives null for that interval and becomes the new baseline, so a
// negative or enormous rate can never be produced.

/** The most bytes per second any single series may report (1 TB/s). A larger value is a measurement error. */
export const MAX_RATE_PER_SECOND = 1_000_000_000_000;

interface Baseline {
  readonly values: readonly number[];
  readonly atMs: number;
}

export class CounterRates {
  private readonly baselines = new Map<string, Baseline>();

  /**
   * Compares `values` (cumulative counters) with the previous reading of the same series. Returns the
   * elapsed seconds and the per-counter deltas, or `null` when no rate can be computed for this interval
   * (first reading, a counter went down, or time did not move forward). The reading always becomes the
   * new baseline.
   */
  deltas(
    key: string,
    values: readonly number[],
    atMs: number,
  ): { seconds: number; deltas: number[] } | null {
    const previous = this.baselines.get(key);
    this.baselines.set(key, { values: [...values], atMs });
    if (!previous || previous.values.length !== values.length) return null;
    const seconds = (atMs - previous.atMs) / 1000;
    if (!(seconds > 0)) return null;
    const deltas = values.map(
      (value, index) => value - (previous.values[index] ?? 0),
    );
    if (deltas.some((delta) => !Number.isFinite(delta) || delta < 0))
      return null;
    return { seconds, deltas };
  }

  /** Bytes per second of one counter, rounded to a whole number, or `null` (see `deltas`). */
  rate(key: string, value: number, atMs: number): number | null {
    const result = this.deltas(key, [value], atMs);
    if (!result) return null;
    return Math.round((result.deltas[0] ?? 0) / result.seconds);
  }

  /** Forgets every series whose key starts with `prefix` and is not in `keep` (a device that went away). */
  prune(prefix: string, keep: ReadonlySet<string>): void {
    for (const key of this.baselines.keys()) {
      if (key.startsWith(prefix) && !keep.has(key)) this.baselines.delete(key);
    }
  }
}

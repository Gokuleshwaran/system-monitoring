// Turns history points into chart series (E8-9, E8-12). The API omits buckets with no data and never returns 0 for
// them, so a chart must not draw a line across the hole: a `null` point is inserted after every gap, which breaks the
// line there (Recharts leaves a null undrawn when `connectNulls` is off).
import { detectGaps } from '@smd/api-contracts';

export interface SeriesPoint {
  /** Bucket start, milliseconds since the epoch (UTC). */
  readonly t: number;
  readonly v: number | null;
}

export function toSeries<P extends { readonly t: string }>(
  points: readonly P[],
  pick: (point: P) => number | null | undefined,
  bucketSeconds: number,
): SeriesPoint[] {
  const gapAfter = new Set(
    detectGaps(points, bucketSeconds).map((gap) => gap.after),
  );
  const series: SeriesPoint[] = [];
  for (const point of points) {
    const t = Date.parse(point.t);
    series.push({ t, v: pick(point) ?? null });
    if (gapAfter.has(point.t)) {
      series.push({ t: t + bucketSeconds * 1000, v: null });
    }
  }
  return series;
}

export interface SeriesSummary {
  readonly count: number;
  readonly latest: number | null;
  readonly min: number | null;
  readonly max: number | null;
}

export function summarize(series: readonly SeriesPoint[]): SeriesSummary {
  const values = series.flatMap((p) => (p.v === null ? [] : [p.v]));
  if (values.length === 0) {
    return { count: 0, latest: null, min: null, max: null };
  }
  return {
    count: values.length,
    latest: values[values.length - 1] ?? null,
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "2026-12-03 10:15:00 UTC": timestamps are UTC everywhere (CLAUDE.md section 7). */
export function formatUtc(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
}

/** A short axis label: the time for a window of a day or less, the date and time for a longer one. */
export function formatTick(ms: number, spanMs: number): string {
  const d = new Date(ms);
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return spanMs > 24 * 3600 * 1000
    ? `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${time}`
    : time;
}

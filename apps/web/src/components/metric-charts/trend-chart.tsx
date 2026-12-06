'use client';

// A line chart over time for one metric (E8-9, E8-12). Hand-built around Recharts (design decision D2). The chart is
// hidden from assistive technology and replaced by a text alternative that states the latest, lowest and highest
// value; hovering shows the exact value and its UTC sample time. Gaps in the data are gaps in the line.
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { SeriesPoint } from './series';
import { formatTick, formatUtc, summarize } from './series';
import styles from './metric-charts.module.css';

export interface TrendChartProps {
  readonly title: string;
  /** What the window is, for the text alternative: "last 15 minutes". */
  readonly windowLabel: string;
  readonly series: readonly SeriesPoint[];
  readonly format: (value: number) => string;
  /** Fixed value axis, for percentages: `[0, 100]`. */
  readonly domain?: readonly [number, number];
  /** Horizontal guide lines at the warning and critical levels. */
  readonly warningAt?: number;
  readonly criticalAt?: number | null;
  /** Vertical marks, for example where the machine's address changed. */
  readonly markers?: readonly { readonly t: number; readonly label: string }[];
  readonly height?: number;
}

export function TrendChart({
  title,
  windowLabel,
  series,
  format,
  domain,
  warningAt,
  criticalAt,
  markers = [],
  height = 160,
}: TrendChartProps) {
  const summary = summarize(series);
  if (summary.count === 0) {
    return (
      <p className={styles.unavailable}>
        {title}: no data in the {windowLabel}.
      </p>
    );
  }
  const first = series[0]?.t ?? 0;
  const last = series[series.length - 1]?.t ?? first;
  const span = last - first;
  const inWindow = markers.filter((m) => m.t >= first && m.t <= last);
  const alternative =
    `${title}, ${windowLabel}: latest ${format(summary.latest ?? 0)}, ` +
    `lowest ${format(summary.min ?? 0)}, highest ${format(summary.max ?? 0)}.` +
    (inWindow.length > 0
      ? ` Marked: ${inWindow.map((m) => `${m.label} at ${formatUtc(m.t)}`).join('; ')}.`
      : '');

  return (
    <figure className={styles.figure}>
      <figcaption>{alternative}</figcaption>
      <div aria-hidden="true">
        <ResponsiveContainer width="100%" height={height}>
          <LineChart
            // The figure caption is the text alternative; the drawing is hidden from assistive technology, so its
            // keyboard layer (a focusable svg) is off too.
            accessibilityLayer={false}
            data={series as SeriesPoint[]}
            margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
          >
            <CartesianGrid stroke="var(--color-border)" vertical={false} />
            <XAxis
              dataKey="t"
              type="number"
              scale="time"
              domain={['dataMin', 'dataMax']}
              tickFormatter={(ms: number) => formatTick(ms, span)}
              stroke="var(--color-text-muted)"
              fontSize={12}
            />
            <YAxis
              {...(domain ? { domain: [...domain] } : {})}
              tickFormatter={(value: number) => format(value)}
              stroke="var(--color-text-muted)"
              fontSize={12}
              width={64}
            />
            <Tooltip
              formatter={(value) =>
                typeof value === 'number' ? format(value) : 'n/a'
              }
              labelFormatter={(ms) => formatUtc(Number(ms))}
              contentStyle={{
                background: 'var(--color-surface)',
                border: '1px solid var(--color-border)',
                color: 'var(--color-text)',
              }}
            />
            {warningAt === undefined ? null : (
              <ReferenceLine
                y={warningAt}
                stroke="var(--color-warn)"
                strokeDasharray="4 4"
              />
            )}
            {criticalAt === undefined || criticalAt === null ? null : (
              <ReferenceLine
                y={criticalAt}
                stroke="var(--color-danger)"
                strokeDasharray="4 4"
              />
            )}
            {markers
              .filter((marker) => marker.t >= first && marker.t <= last)
              .map((marker) => (
                <ReferenceLine
                  key={`${marker.t}-${marker.label}`}
                  x={marker.t}
                  stroke="var(--color-text-muted)"
                  strokeDasharray="2 2"
                  label={{
                    value: marker.label,
                    fontSize: 11,
                    fill: 'var(--color-text-muted)',
                  }}
                />
              ))}
            <Line
              name={title}
              dataKey="v"
              type="monotone"
              stroke="var(--color-accent)"
              strokeWidth={2}
              dot={false}
              connectNulls={false}
              isAnimationActive={false}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </figure>
  );
}

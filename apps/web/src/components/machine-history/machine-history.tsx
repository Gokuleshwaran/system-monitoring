'use client';

// The history page of one machine (E8-12, design D4): one chart per metric over a chosen window. The window is in the
// URL (`?range=`), so a link shows the same view. The data is the API's server-side downsampled history (D4), so the
// number of points is bounded by the window; it is read on demand and not polled. When the range changes the request
// key changes and SWR drops the answer of the old request, so a slow old answer can never replace the new one. Empty
// buckets are gaps in the line, never zeros. Markers show where the machine's address changed.
import { metricsHistoryContract } from '@smd/api-contracts';
import type { HistoryPoint } from '@smd/api-contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMemo } from 'react';
import { useApi } from '../../lib/api';
import { useSelectedMachine } from '../machine-scope/machine-scope';
import { formatPct, formatRate } from '../machine-overview/format';
import { toSeries } from '../metric-charts/series';
import { thresholdsFor } from '../metric-charts/thresholds';
import { TrendChart } from '../metric-charts/trend-chart';
import styles from './machine-history.module.css';
import { HISTORY_RANGES, parseRange, RANGE_LABEL } from './ranges';
import type { HistoryRange } from './ranges';

interface ChartSpec {
  readonly title: string;
  readonly pick: (point: HistoryPoint) => number | null | undefined;
  readonly format: (value: number) => string;
  readonly percent?: 'cpu' | 'memory' | 'disk' | 'gpu';
}

const CHARTS: readonly ChartSpec[] = [
  {
    title: 'CPU usage',
    pick: (p) => p.cpu_pct?.avg,
    format: formatPct,
    percent: 'cpu',
  },
  {
    title: 'Memory used',
    pick: (p) => p.mem_used_pct?.avg,
    format: formatPct,
    percent: 'memory',
  },
  {
    title: 'GPU usage',
    pick: (p) => p.gpu_util_pct?.avg,
    format: formatPct,
    percent: 'gpu',
  },
  {
    title: 'Fullest disk volume',
    pick: (p) => p.disk_used_pct_max,
    format: formatPct,
    percent: 'disk',
  },
  { title: 'Disk read', pick: (p) => p.disk_read_bps, format: formatRate },
  { title: 'Disk write', pick: (p) => p.disk_write_bps, format: formatRate },
  { title: 'Network receive', pick: (p) => p.net_rx_bps, format: formatRate },
  { title: 'Network send', pick: (p) => p.net_tx_bps, format: formatRate },
];

export function MachineHistory() {
  const { ip, machine } = useSelectedMachine();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const range = parseRange(searchParams.get('range'));

  const { data, error, isLoading, mutate } = useApi(metricsHistoryContract, {
    params: { ip },
    query: { range },
  });

  const markers = useMemo(
    () =>
      (machine.ip_history ?? [])
        .filter((h) => h.previous_ip !== null)
        .map((h) => ({
          t: Date.parse(h.assigned_at),
          label: 'address changed',
        })),
    [machine.ip_history],
  );

  const choose = (next: HistoryRange) =>
    router.replace(`${pathname}?range=${next}`, { scroll: false });

  const bucket = data?.bucket_seconds ?? 0;
  const bucketText =
    bucket >= 3600
      ? `${bucket / 3600} h`
      : bucket >= 60
        ? `${Math.round(bucket / 60)} min`
        : `${bucket} s`;

  return (
    <section aria-labelledby="history-heading">
      <h1 id="history-heading">History of {ip}</h1>

      <div role="group" aria-label="Time range" className={styles.ranges}>
        {HISTORY_RANGES.map((r) => (
          <button
            key={r}
            type="button"
            aria-pressed={r === range}
            className={r === range ? styles.active : undefined}
            onClick={() => choose(r)}
          >
            {r}
          </button>
        ))}
      </div>

      {error ? (
        <div role="alert" className={styles.problem}>
          <p>
            Could not load the history: {error.message}
            {error.requestId ? ` (request id ${error.requestId})` : ''}
          </p>
          <button type="button" onClick={() => void mutate()}>
            Try again
          </button>
        </div>
      ) : null}

      {isLoading ? <p role="status">Loading the history…</p> : null}

      {data ? (
        <>
          <p className={styles.note}>
            {RANGE_LABEL[range]}. Each point is the average of {bucketText} (
            {data.source === 'rollup' ? 'hourly summary data' : 'raw samples'}
            ). Missing data is shown as a gap, not as zero.
          </p>
          <div className={styles.grid}>
            {CHARTS.map((chart) => {
              const series = toSeries(
                data.points,
                chart.pick,
                data.bucket_seconds,
              );
              const limits = chart.percent
                ? thresholdsFor(chart.percent)
                : null;
              return (
                <section
                  key={chart.title}
                  className={styles.card}
                  aria-label={chart.title}
                >
                  <h2>{chart.title}</h2>
                  <TrendChart
                    title={chart.title}
                    windowLabel={RANGE_LABEL[range]}
                    series={series}
                    format={chart.format}
                    {...(limits
                      ? {
                          domain: [0, 100] as const,
                          warningAt: limits.warning,
                          criticalAt: limits.critical,
                        }
                      : {})}
                    markers={markers}
                  />
                </section>
              );
            })}
          </div>
        </>
      ) : null}
    </section>
  );
}

'use client';

// The machine overview (E8-8, design D2 and D3): identity, state and the latest value of every metric group of the
// selected machine. The machine record comes from the scope above (D2, polled); the latest metrics (D3) are polled
// here every 5 s, paused while the tab is hidden. A group the machine does not report says so and why; it never shows
// a 0. Uptime and agent version are not in the viewer-readable contracts (D2, D3), so they are not shown here.
import {
  latestMetricsContract,
  metricsHistoryContract,
} from '@smd/api-contracts';
import type {
  LatestMetrics,
  MachineDetail,
  MetricsHistory,
} from '@smd/api-contracts';
import { encodeIpForPath } from '@smd/validation';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { useMemo } from 'react';
import { LATEST_POLL_MS, useApi } from '../../lib/api';
import { formatAgo, useReportLastUpdated } from '../app-shell';
import { StatusBadge } from '../machine-inventory/machine-inventory';
import { LevelMeter } from '../metric-charts/level-meter';
import { toSeries } from '../metric-charts/series';
import { thresholdsFor } from '../metric-charts/thresholds';
import { TrendChart } from '../metric-charts/trend-chart';
import { useSelectedMachine } from '../machine-scope/machine-scope';
import {
  formatBytes,
  formatNumber,
  formatPct,
  formatRate,
  NOT_AVAILABLE,
} from './format';
import styles from './machine-overview.module.css';

/** The short trend under the live numbers: the last 15 minutes, refreshed every 15 s. */
const TREND_RANGE = '15m';
const TREND_POLL_MS = 15_000;

const AGENT_STATE_TEXT = {
  active: 'An active agent reports for this address.',
  moved: 'The agent of this record now reports from another address.',
  revoked: 'The agent of this record was revoked.',
  none: 'No agent has been enrolled on this address.',
} as const;

const GPU_REASON = {
  unsupported:
    'Not available: this machine has no supported GPU (NVIDIA only in this release).',
  permission_denied: 'Not available: the agent is not allowed to read the GPU.',
  supported: 'Not available: the agent is not reporting GPU data right now.',
} as const;

function Card({
  title,
  sampledAt,
  now,
  children,
}: {
  title: string;
  sampledAt: string | null;
  now: number;
  children: ReactNode;
}) {
  return (
    <section className={styles.card} aria-label={title}>
      <h3>{title}</h3>
      {children}
      {sampledAt ? (
        <p className={styles.fresh}>
          Sampled {formatAgo(now, Date.parse(sampledAt))}
        </p>
      ) : null}
    </section>
  );
}

function Unavailable({ children }: { children: ReactNode }) {
  return <p className={styles.unavailable}>{children}</p>;
}

function Rows({ rows }: { rows: readonly (readonly [string, string])[] }) {
  return (
    <dl className={styles.rows}>
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function SystemDetails({ machine }: { machine: MachineDetail }) {
  const os =
    machine.os_version ??
    (machine.os_family === 'windows' ? 'Windows' : 'Linux');
  return (
    <section className={styles.card} aria-label="System details">
      <h3>System</h3>
      <Rows
        rows={[
          ['Hostname', machine.hostname ?? 'unknown'],
          ['Operating system', os],
          ['Architecture', machine.arch ?? NOT_AVAILABLE],
          [
            'Processor',
            machine.cpu_model
              ? `${machine.cpu_model}${
                  machine.cpu_logical_cores === null
                    ? ''
                    : ` (${machine.cpu_logical_cores} logical cores)`
                }`
              : NOT_AVAILABLE,
          ],
          ['Memory', formatBytes(machine.ram_total_bytes)],
          [
            'Kind',
            machine.is_vm === null
              ? NOT_AVAILABLE
              : machine.is_vm
                ? 'Virtual machine'
                : 'Physical machine',
          ],
          ['Agent', AGENT_STATE_TEXT[machine.agent_state ?? 'none']],
        ]}
      />
    </section>
  );
}

function IpHistory({ machine }: { machine: MachineDetail }) {
  const history = machine.ip_history ?? [];
  const earlier = history.filter((h) => h.previous_ip !== null);
  if (earlier.length === 0) return null;
  return (
    <section className={styles.card} aria-label="Address history">
      <h3>Earlier addresses of this host</h3>
      <p className={styles.fresh}>
        The same agent held these addresses before. Their data stays with the
        old address; nothing is merged.
      </p>
      <ul>
        {earlier.map((h) =>
          h.previous_ip === null ? null : (
            <li key={`${h.assigned_at}-${h.previous_ip}`}>
              <Link href={`/machines/${encodeIpForPath(h.previous_ip)}`}>
                {h.previous_ip}
              </Link>{' '}
              (until {h.assigned_at.slice(0, 16).replace('T', ' ')} UTC)
            </li>
          ),
        )}
      </ul>
    </section>
  );
}

function Cards({
  machine,
  m,
  history,
  now,
}: {
  machine: MachineDetail;
  m: LatestMetrics;
  history: MetricsHistory | undefined;
  now: number;
}) {
  const bucket = history?.bucket_seconds ?? 5;
  const cpuSeries = toSeries(
    history?.points ?? [],
    (p) => p.cpu_pct?.avg,
    bucket,
  );
  const memSeries = toSeries(
    history?.points ?? [],
    (p) => p.mem_used_pct?.avg,
    bucket,
  );
  const cpuLimits = thresholdsFor('cpu');
  const memLimits = thresholdsFor('memory');
  const { cpu, memory, gpu, disk, network } = m;
  return (
    <div className={styles.grid}>
      <Card title="CPU" sampledAt={cpu.sampled_at} now={now}>
        {cpu.available ? (
          <>
            <LevelMeter
              label="CPU usage"
              kind="cpu"
              value={cpu.cpu_pct}
              text={formatPct(cpu.cpu_pct)}
            />
            <Rows
              rows={[
                ['Usage', formatPct(cpu.cpu_pct)],
                ['User', formatPct(cpu.cpu_user_pct)],
                ['System', formatPct(cpu.cpu_system_pct)],
                ...(machine.capabilities.has_load_average
                  ? ([
                      ['Load average (1 min)', formatNumber(cpu.load_avg_1)],
                    ] as const)
                  : []),
              ]}
            />
            <TrendChart
              title="CPU usage"
              windowLabel="last 15 minutes"
              series={cpuSeries}
              format={(v) => formatPct(v)}
              domain={[0, 100]}
              warningAt={cpuLimits.warning}
              criticalAt={cpuLimits.critical}
            />
          </>
        ) : (
          <Unavailable>Not available: no CPU data received.</Unavailable>
        )}
      </Card>

      <Card title="Memory" sampledAt={memory.sampled_at} now={now}>
        {memory.available ? (
          <>
            <LevelMeter
              label="Memory used"
              kind="memory"
              value={memory.used_pct}
              text={formatPct(memory.used_pct)}
            />
            <Rows
              rows={[
                ['Used', formatPct(memory.used_pct)],
                [
                  'In use',
                  `${formatBytes(memory.used_bytes)} of ${formatBytes(memory.total_bytes)}`,
                ],
                [
                  'Available',
                  memory.used_bytes === null || memory.total_bytes === null
                    ? NOT_AVAILABLE
                    : formatBytes(
                        Math.max(0, memory.total_bytes - memory.used_bytes),
                      ),
                ],
                ['Swap in use', formatBytes(memory.swap_used_bytes)],
              ]}
            />
            <TrendChart
              title="Memory used"
              windowLabel="last 15 minutes"
              series={memSeries}
              format={(v) => formatPct(v)}
              domain={[0, 100]}
              warningAt={memLimits.warning}
              criticalAt={memLimits.critical}
            />
          </>
        ) : (
          <Unavailable>Not available: no memory data received.</Unavailable>
        )}
      </Card>

      <Card title="GPU" sampledAt={gpu.sampled_at} now={now}>
        {gpu.available ? (
          <Rows
            rows={[
              ['Usage', formatPct(gpu.util_pct)],
              ['Memory in use', formatBytes(gpu.mem_used_bytes)],
              ['Temperature', formatNumber(gpu.temp_c, ' °C')],
              ['Power', formatNumber(gpu.power_w, ' W')],
            ]}
          />
        ) : (
          <Unavailable>
            {GPU_REASON[machine.capabilities.gpu_status]}
          </Unavailable>
        )}
      </Card>

      <Card title="Disk" sampledAt={disk.sampled_at} now={now}>
        {disk.available ? (
          <>
            <Rows
              rows={[
                ['Fullest volume', formatPct(disk.used_pct_max)],
                ['Read', formatRate(disk.read_bps)],
                ['Write', formatRate(disk.write_bps)],
              ]}
            />
            {disk.volumes.length > 0 ? (
              <ul className={styles.devices} aria-label="Volumes">
                {disk.volumes.map((v) => (
                  <li key={v.device}>
                    {v.device}: {formatBytes(v.used_bytes)} of{' '}
                    {formatBytes(v.total_bytes)}
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : (
          <Unavailable>Not available: no disk data received.</Unavailable>
        )}
      </Card>

      <Card title="Network" sampledAt={network.sampled_at} now={now}>
        {network.available ? (
          <>
            <Rows
              rows={[
                ['Receive', formatRate(network.rx_bps)],
                ['Send', formatRate(network.tx_bps)],
              ]}
            />
            {network.interfaces.length > 0 ? (
              <ul className={styles.devices} aria-label="Interfaces">
                {network.interfaces.map((n) => (
                  <li key={n.device}>
                    {n.device}: receive {formatRate(n.rx_bps)}, send{' '}
                    {formatRate(n.tx_bps)}
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : (
          <Unavailable>Not available: no network data received.</Unavailable>
        )}
      </Card>
    </div>
  );
}

export function MachineOverview() {
  const { ip, machine } = useSelectedMachine();
  const { data, error, isLoading, mutate } = useApi(
    latestMetricsContract,
    { params: { ip } },
    { pollMs: LATEST_POLL_MS },
  );

  // The screen is as fresh as the newest sample of any group, falling back to the last heartbeat.
  const newest = useMemo(() => {
    const times = [
      data?.cpu.sampled_at,
      data?.memory.sampled_at,
      data?.gpu.sampled_at,
      data?.disk.sampled_at,
      data?.network.sampled_at,
      machine.last_sample_at,
      machine.last_heartbeat_at,
    ].flatMap((t) => (t ? [Date.parse(t)] : []));
    return times.length === 0 ? null : Math.max(...times);
  }, [data, machine.last_sample_at, machine.last_heartbeat_at]);
  useReportLastUpdated(newest);

  const history = useApi(
    metricsHistoryContract,
    { params: { ip }, query: { range: TREND_RANGE, groups: 'cpu,memory' } },
    { pollMs: TREND_POLL_MS },
  );

  const now = Date.now();
  const anyGroup =
    data !== undefined &&
    (data.cpu.available ||
      data.memory.available ||
      data.gpu.available ||
      data.disk.available ||
      data.network.available);

  return (
    <article aria-labelledby="overview-heading">
      <header className={styles.header}>
        <h1 id="overview-heading">
          {ip}
          {machine.hostname ? ` (${machine.hostname})` : ''}
        </h1>
        <StatusBadge status={machine.status} />
        <p className={styles.fresh}>
          {newest === null
            ? 'No data received yet'
            : `Last data ${formatAgo(now, newest)}`}
        </p>
      </header>

      {machine.status === 'offline' ? (
        <p role="status" className={styles.banner}>
          <strong>Offline.</strong> No heartbeat for over 45 seconds. The values
          below are the last ones received.
        </p>
      ) : null}

      {error ? (
        <div role="alert" className={styles.banner}>
          <p>
            Could not load the latest metrics: {error.message}
            {error.requestId ? ` (request id ${error.requestId})` : ''}
          </p>
          <button type="button" onClick={() => void mutate()}>
            Try again
          </button>
        </div>
      ) : null}

      <div className={styles.grid}>
        <SystemDetails machine={machine} />
        <IpHistory machine={machine} />
      </div>

      {isLoading ? <p role="status">Loading the latest metrics…</p> : null}
      {data && !anyGroup ? (
        <p role="status">
          No metrics have been received from this machine yet.
        </p>
      ) : null}
      {data && anyGroup ? (
        <Cards machine={machine} m={data} history={history.data} now={now} />
      ) : null}
    </article>
  );
}

// GPU content of the overview (E8-10). One card per NVIDIA GPU with usage, memory and temperature, or an explicit
// reason why there is nothing to show: no GPU detected, an unsupported GPU (NVIDIA only in release 1), the agent not
// allowed to read it, or an agent that is not reporting right now. A missing value is "n/a", never 0. Values older than
// `GPU_STALE_SECONDS` (six missed 5 s samples) are labelled with their age instead of being shown as current.
import type { LatestMetrics, MachineDetail } from '@smd/api-contracts';
import { formatAgo } from '../app-shell';
import { LevelMeter } from '../metric-charts/level-meter';
import { formatBytes, formatNumber, formatPct, NOT_AVAILABLE } from './format';
import styles from './machine-overview.module.css';

export const GPU_STALE_SECONDS = 30;

export function gpuReason(machine: MachineDetail): string {
  const { gpu_status, gpu_count, gpu_vendor } = machine.capabilities;
  if (gpu_status === 'permission_denied') {
    return 'Not available: the agent is not allowed to read the GPU.';
  }
  if (gpu_status === 'supported') {
    return 'Not available: the agent is not reporting GPU data right now.';
  }
  if (gpu_count === 0) return 'Not available: no GPU detected on this machine.';
  if (gpu_vendor) {
    return `Not available: a ${gpu_vendor} GPU was found, but only NVIDIA GPUs are supported in this release.`;
  }
  return 'Not available: this machine has no supported GPU (NVIDIA only in this release).';
}

function Facts({ rows }: { rows: readonly (readonly [string, string])[] }) {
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

export function GpuContent({
  machine,
  m,
  now,
}: {
  machine: MachineDetail;
  m: LatestMetrics;
  now: number;
}) {
  const { gpu, gpus } = m;
  if (!gpu.available) {
    return <p className={styles.unavailable}>{gpuReason(machine)}</p>;
  }

  const ageSeconds = gpu.sampled_at
    ? Math.round((now - Date.parse(gpu.sampled_at)) / 1000)
    : null;
  const old =
    machine.status !== 'online' ||
    (ageSeconds !== null && ageSeconds > GPU_STALE_SECONDS);
  const { gpu_vendor, gpu_driver_version } = machine.capabilities;
  // Without per-GPU rows the machine-level group is the only GPU there is.
  const devices =
    gpus.length > 0
      ? gpus
      : [
          {
            device: 'GPU',
            util_pct: gpu.util_pct,
            mem_used_bytes: gpu.mem_used_bytes,
            temp_c: gpu.temp_c,
          },
        ];

  return (
    <>
      {old && gpu.sampled_at ? (
        <p role="status" className={styles.unavailable}>
          Last values, from {formatAgo(now, Date.parse(gpu.sampled_at))}; not
          current.
        </p>
      ) : null}
      {gpu_vendor || gpu_driver_version ? (
        <p className={styles.fresh}>
          {gpu_vendor ?? 'GPU'}
          {gpu_driver_version ? `, driver ${gpu_driver_version}` : ''}
        </p>
      ) : null}
      {devices.map((device) => (
        <section
          key={device.device}
          aria-label={`GPU ${device.device}`}
          className={styles.subCard}
        >
          <h4>{devices.length > 1 ? `GPU ${device.device}` : 'Usage'}</h4>
          <LevelMeter
            label={`GPU ${device.device} usage`}
            kind="gpu"
            value={device.util_pct}
            text={formatPct(device.util_pct)}
          />
          <Facts
            rows={[
              ['Usage', formatPct(device.util_pct)],
              ['Memory in use', formatBytes(device.mem_used_bytes)],
              ['Temperature', formatNumber(device.temp_c, ' °C')],
            ]}
          />
        </section>
      ))}
      {gpu.power_w === null ? null : (
        <Facts rows={[['Power', formatNumber(gpu.power_w, ' W')]]} />
      )}
      {devices.length === 0 ? <p>{NOT_AVAILABLE}</p> : null}
    </>
  );
}

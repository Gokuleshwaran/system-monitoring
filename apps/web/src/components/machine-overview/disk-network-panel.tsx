// Disk and network content of the overview (E8-11). Disk: each volume with used, total and percentage, styled with the
// decision J levels (warning 85 %, critical 95 %, as text and colour). Network: total and per-interface throughput.
// A value the agent could not measure (for example after a counter reset, which the agent drops rather than guess) is
// "n/a", never 0. The contract does not say which interface is the default-route interface, so none is highlighted.
import type { LatestMetrics } from '@smd/api-contracts';
import { LevelMeter } from '../metric-charts/level-meter';
import { formatBytes, formatPct, formatRate } from './format';
import styles from './machine-overview.module.css';
import { ScrollRegion } from '../states';

type Volume = LatestMetrics['disk']['volumes'][number];

/** Used share of a volume in percent, or null when either size is unknown or the volume has no size. */
export function volumePct(volume: Volume): number | null {
  const { used_bytes, total_bytes } = volume;
  if (used_bytes === null || total_bytes === null || total_bytes === 0) {
    return null;
  }
  return Math.min(100, (used_bytes / total_bytes) * 100);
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

export function DiskContent({ disk }: { disk: LatestMetrics['disk'] }) {
  if (!disk.available) {
    return (
      <p className={styles.unavailable}>
        Not available: no disk data received.
      </p>
    );
  }
  return (
    <>
      <Facts
        rows={[
          ['Fullest volume', formatPct(disk.used_pct_max)],
          ['Read', formatRate(disk.read_bps)],
          ['Write', formatRate(disk.write_bps)],
        ]}
      />
      {disk.volumes.map((volume) => {
        const pct = volumePct(volume);
        return (
          <section
            key={volume.device}
            aria-label={`Volume ${volume.device}`}
            className={styles.subCard}
          >
            <h4>{volume.device}</h4>
            <LevelMeter
              label={`Volume ${volume.device} used`}
              kind="disk"
              value={pct}
              text={formatPct(pct)}
            />
            <Facts
              rows={[
                ['Used', formatBytes(volume.used_bytes)],
                ['Total', formatBytes(volume.total_bytes)],
                ['Share', formatPct(pct)],
                ['Read', formatRate(volume.read_bps)],
                ['Write', formatRate(volume.write_bps)],
              ]}
            />
          </section>
        );
      })}
    </>
  );
}

export function NetworkContent({
  network,
}: {
  network: LatestMetrics['network'];
}) {
  if (!network.available) {
    return (
      <p className={styles.unavailable}>
        Not available: no network data received.
      </p>
    );
  }
  return (
    <>
      <Facts
        rows={[
          ['Receive', formatRate(network.rx_bps)],
          ['Send', formatRate(network.tx_bps)],
        ]}
      />
      {network.interfaces.length > 0 ? (
        <ScrollRegion label="Throughput per interface">
          <table className={styles.table}>
            <caption className={styles.hidden}>
              Throughput per interface
            </caption>
            <thead>
              <tr>
                <th scope="col">Interface</th>
                <th scope="col">Receive</th>
                <th scope="col">Send</th>
              </tr>
            </thead>
            <tbody>
              {network.interfaces.map((nic) => (
                <tr key={nic.device}>
                  <th scope="row">{nic.device}</th>
                  <td>{formatRate(nic.rx_bps)}</td>
                  <td>{formatRate(nic.tx_bps)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      ) : null}
    </>
  );
}

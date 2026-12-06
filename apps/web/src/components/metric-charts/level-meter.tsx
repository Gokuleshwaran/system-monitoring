// A horizontal meter for a percentage (E8-9). The level (normal, warning, critical) is written out as text and the
// bar has a pattern-free fill whose width is the value, so the state never depends on colour alone.
import { levelFor, LEVEL_TEXT } from './thresholds';
import type { MetricKind } from './thresholds';
import styles from './metric-charts.module.css';

export function LevelMeter({
  label,
  kind,
  value,
  text,
}: {
  label: string;
  kind: MetricKind;
  value: number | null;
  /** The formatted value, for people and screen readers. */
  text: string;
}) {
  const level = levelFor(kind, value);
  if (value === null || level === null) {
    return <p className={styles.unavailable}>{label}: not available</p>;
  }
  const summary = `${text}, ${LEVEL_TEXT[level].toLowerCase()}`;
  return (
    <div className={styles.meterRow}>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(value * 10) / 10}
        aria-valuetext={summary}
        className={styles.meter}
      >
        <div
          className={`${styles.fill} ${styles[level]}`}
          style={{ width: `${Math.min(100, Math.max(0, value))}%` }}
        />
      </div>
      <span className={`${styles.levelText} ${styles[`${level}Text`]}`}>
        {LEVEL_TEXT[level]}
      </span>
    </div>
  );
}

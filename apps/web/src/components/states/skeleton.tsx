// A placeholder while data loads. It is hidden from assistive technology; the region that loads announces itself
// with `aria-busy` and a visible-to-all status line, so a screen reader is not read a list of grey boxes.
import styles from './states.module.css';

export function Skeleton({
  lines = 3,
  label,
}: {
  /** How many grey bars to draw. */
  lines?: number;
  /** What is loading, spoken once ("Loading machines"). */
  label: string;
}) {
  return (
    <div role="status" aria-busy="true" className={styles.lines}>
      <span className="visually-hidden">{label}…</span>
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} aria-hidden="true" className={styles.skeleton} />
      ))}
    </div>
  );
}

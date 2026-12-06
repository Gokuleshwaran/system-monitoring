// A horizontally scrolling area for a wide table. It is a named region that takes keyboard focus, so a keyboard user
// can scroll it with the arrow keys; without this a table wider than the screen is out of reach (WCAG 2.1.1).
import type { ReactNode } from 'react';
import styles from './states.module.css';

export function ScrollRegion({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div
      role="region"
      aria-label={`${label} table`}
      tabIndex={0}
      className={styles.scroll}
    >
      {children}
    </div>
  );
}

// "There is nothing here", with the reason and, when there is one, the way forward. Never an error and never a 0.
import type { ReactNode } from 'react';
import styles from './states.module.css';

export function EmptyState({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div role="status" className={styles.empty}>
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
    </div>
  );
}

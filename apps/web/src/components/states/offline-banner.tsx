'use client';

// Shown across the whole shell when the browser has no network, so a stale screen is never mistaken for a quiet fleet.
import { useSyncExternalStore } from 'react';
import styles from './states.module.css';

function subscribe(listener: () => void): () => void {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}

export function useOnline(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => navigator.onLine,
    () => true,
  );
}

export function OfflineBanner() {
  if (useOnline()) return null;
  return (
    <div role="status" className={styles.offline}>
      <p>
        <strong>You are offline.</strong> The values on screen are the last ones
        received and will refresh when the connection returns.
      </p>
    </div>
  );
}

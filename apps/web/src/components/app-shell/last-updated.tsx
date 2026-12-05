'use client';

// The global "last updated" indicator (E8-5). Pages that show live data report the time of their newest data with
// `useReportLastUpdated`; the shell shows the newest of all reports, so a user always sees how fresh the screen is.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
} from 'react';
import type { ReactNode } from 'react';

interface LastUpdatedApi {
  readonly newest: number | null;
  report(id: string, at: number | null): void;
}

const LastUpdatedContext = createContext<LastUpdatedApi | null>(null);

export function LastUpdatedProvider({ children }: { children: ReactNode }) {
  const [reports, setReports] = useState<ReadonlyMap<string, number>>(
    new Map(),
  );
  // `report` must keep its identity: pages call it from an effect that depends on it, so a new function on every
  // render would make that effect run again after every report, forever.
  const report = useCallback((id: string, at: number | null) => {
    setReports((previous) => {
      if (at === null ? !previous.has(id) : previous.get(id) === at) {
        return previous;
      }
      const next = new Map(previous);
      if (at === null) next.delete(id);
      else next.set(id, at);
      return next;
    });
  }, []);
  const api = useMemo<LastUpdatedApi>(
    () => ({
      newest: reports.size === 0 ? null : Math.max(...reports.values()),
      report,
    }),
    [reports, report],
  );
  return (
    <LastUpdatedContext.Provider value={api}>
      {children}
    </LastUpdatedContext.Provider>
  );
}

/** Reports the time of a page's newest data; stops reporting when the page goes away. Without a provider it does nothing. */
export function useReportLastUpdated(at: Date | number | null | undefined) {
  const api = useContext(LastUpdatedContext);
  const id = useId();
  const value = at instanceof Date ? at.getTime() : (at ?? null);
  const report = api?.report;
  useEffect(() => {
    report?.(id, value);
    return () => report?.(id, null);
  }, [report, id, value]);
}

/** "3 s ago", "2 min ago", "1 h ago". */
export function formatAgo(nowMs: number, thenMs: number): string {
  const seconds = Math.max(0, Math.round((nowMs - thenMs) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

export function LastUpdatedIndicator() {
  const api = useContext(LastUpdatedContext);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const newest = api?.newest ?? null;
  return (
    <p aria-label="Last updated">
      {newest === null ? (
        'Updated: no data yet'
      ) : (
        <>
          Updated{' '}
          <time dateTime={new Date(newest).toISOString()}>
            {formatAgo(now, newest)}
          </time>
        </>
      )}
    </p>
  );
}

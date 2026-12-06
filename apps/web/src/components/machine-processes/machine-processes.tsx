'use client';

// The process explorer of one machine (E8-13, design D5 and D6): the latest top processes by CPU and by memory (D5,
// polled every 5 s) and the full inventory (D6) with server-side sorting and cursor paging. Only names, process ids,
// CPU and memory are shown: the agent collects no command lines, users or environment (CLAUDE.md section 8). A value
// the agent could not read is "n/a", never 0.
//
// Polling and paging: an inventory page cursor belongs to one capture and expires, so only the first page is
// refreshed (every 30 s, the capture interval). On a later page nothing is refreshed behind the reader's back; if the
// server still answers `cursor_expired`, the page offers "Reload list", which returns to the first page.
import {
  inventoryViewContract,
  topProcessesViewContract,
} from '@smd/api-contracts';
import type { InventoryView, TopProcessesView } from '@smd/api-contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { LATEST_POLL_MS, useApi } from '../../lib/api';
import { formatAgo, useReportLastUpdated } from '../app-shell';
import {
  formatBytes,
  formatPct,
  NOT_AVAILABLE,
} from '../machine-overview/format';
import { useSelectedMachine } from '../machine-scope/machine-scope';
import styles from './machine-processes.module.css';
import { ErrorPanel, Skeleton, ScrollRegion } from '../states';

const INVENTORY_POLL_MS = 30_000;
const PAGE_SIZE = 25;

type View = 'top' | 'all';
type SortKey = 'cpu_pct' | 'mem_bytes' | 'name' | 'pid';
type Order = 'asc' | 'desc';

const SORT_LABEL: Readonly<Record<SortKey, string>> = {
  cpu_pct: 'CPU',
  mem_bytes: 'Memory',
  name: 'Name',
  pid: 'PID',
};
/** The natural first direction of each column: biggest first for numbers, A to Z for names. */
const FIRST_ORDER: Readonly<Record<SortKey, Order>> = {
  cpu_pct: 'desc',
  mem_bytes: 'desc',
  name: 'asc',
  pid: 'asc',
};

function parseView(value: string | null): View {
  return value === 'all' ? 'all' : 'top';
}

function PrivacyNote() {
  return (
    <p className={styles.note}>
      Only the process name, ID, CPU and memory are collected. Command lines,
      user names and environment variables are never read.
    </p>
  );
}

type TopRow = TopProcessesView['by_cpu'][number];

function TopTable({ title, rows }: { title: string; rows: readonly TopRow[] }) {
  return (
    <section aria-label={title} className={styles.card}>
      <h2>{title}</h2>
      {rows.length === 0 ? (
        <p className={styles.muted}>No processes in this snapshot.</p>
      ) : (
        <ScrollRegion label={title}>
          <table className={styles.table}>
            <caption className={styles.hidden}>{title}</caption>
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Name</th>
                <th scope="col">PID</th>
                <th scope="col">CPU</th>
                <th scope="col">Memory</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={`${row.rank}-${row.pid}`}>
                  <td>{row.rank}</td>
                  <th scope="row">{row.name}</th>
                  <td>{row.pid}</td>
                  <td>{formatPct(row.cpu_pct)}</td>
                  <td>{formatBytes(row.mem_bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      )}
    </section>
  );
}

function ProblemBox({
  error,
  what,
  onRetry,
}: {
  error: { message: string; requestId?: string | undefined };
  what: string;
  onRetry: () => void;
}) {
  return (
    <ErrorPanel
      title={`Could not load ${what}`}
      error={error}
      onRetry={onRetry}
    />
  );
}

function TopProcesses({ ip }: { ip: string }) {
  const { data, error, isLoading, mutate } = useApi(
    topProcessesViewContract,
    { params: { ip } },
    { pollMs: LATEST_POLL_MS },
  );
  useReportLastUpdated(data ? Date.parse(data.sampled_at) : null);

  if (error && error.code === 'process_data_not_found') {
    return (
      <p role="status">This machine has not reported any process data yet.</p>
    );
  }
  if (error && !data) {
    return (
      <ProblemBox
        error={error}
        what="the top processes"
        onRetry={() => void mutate()}
      />
    );
  }
  if (isLoading || !data) return <Skeleton label="Loading the top processes" />;
  return (
    <>
      <p className={styles.muted}>
        Snapshot from {formatAgo(Date.now(), Date.parse(data.sampled_at))}.
      </p>
      <div className={styles.grid}>
        <TopTable title="Top by CPU" rows={data.by_cpu} />
        <TopTable title="Top by memory" rows={data.by_memory} />
      </div>
    </>
  );
}

function Inventory({ ip }: { ip: string }) {
  const [sort, setSort] = useState<SortKey>('cpu_pct');
  const [order, setOrder] = useState<Order>('desc');
  // The cursors that led to the current page; empty is the first page.
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const [nameFilter, setNameFilter] = useState('');
  const cursor = cursors[cursors.length - 1];

  const query = useMemo(
    () => ({ sort, order, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) }),
    [sort, order, cursor],
  );
  const { data, error, isLoading, mutate } = useApi(
    inventoryViewContract,
    { params: { ip }, query },
    { pollMs: cursors.length === 0 ? INVENTORY_POLL_MS : 0 },
  );
  useReportLastUpdated(data ? Date.parse(data.captured_at) : null);

  // Keep the last good page visible while a refresh or the next page loads.
  const [shown, setShown] = useState<InventoryView | undefined>(undefined);
  useEffect(() => {
    if (data) setShown(data);
  }, [data]);

  const toFirstPage = () => setCursors([]);
  const chooseSort = (key: SortKey) => {
    if (key === sort) setOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
    else {
      setSort(key);
      setOrder(FIRST_ORDER[key]);
    }
    toFirstPage();
  };

  if (error && error.code === 'process_data_not_found') {
    return (
      <p role="status">
        This machine has not reported a process inventory yet.
      </p>
    );
  }
  const view = data ?? shown;
  const filter = nameFilter.trim().toLowerCase();
  const rows = (view?.items ?? []).filter((p) =>
    p.name.toLowerCase().includes(filter),
  );

  return (
    <>
      {error?.code === 'cursor_expired' ? (
        <div role="alert" className={styles.problem}>
          <p>
            This page of the list is out of date because a newer capture
            replaced it.
          </p>
          <button type="button" onClick={toFirstPage}>
            Reload list
          </button>
        </div>
      ) : error ? (
        <ProblemBox
          error={error}
          what="the process list"
          onRetry={() => void mutate()}
        />
      ) : null}

      <label className={styles.filter}>
        Filter this page by name
        <input
          type="search"
          value={nameFilter}
          maxLength={64}
          onChange={(event) => setNameFilter(event.target.value)}
        />
      </label>

      {isLoading && !view ? (
        <Skeleton label="Loading the process list" />
      ) : null}

      {view ? (
        <>
          <p className={styles.muted}>
            {view.process_count} processes, captured{' '}
            {formatAgo(Date.now(), Date.parse(view.captured_at))}.
            {filter ? ' The filter only hides rows of the page shown.' : ''}
          </p>
          {rows.length === 0 ? (
            <p role="status">
              {view.items.length === 0
                ? 'No processes.'
                : 'No process on this page matches the filter.'}
            </p>
          ) : (
            <ScrollRegion label="All processes">
              <table className={styles.table}>
                <caption className={styles.hidden}>All processes</caption>
                <thead>
                  <tr>
                    {(['name', 'pid', 'cpu_pct', 'mem_bytes'] as const).map(
                      (key) => (
                        <th
                          key={key}
                          scope="col"
                          aria-sort={
                            key === sort
                              ? order === 'asc'
                                ? 'ascending'
                                : 'descending'
                              : 'none'
                          }
                        >
                          <button type="button" onClick={() => chooseSort(key)}>
                            {SORT_LABEL[key]}
                            {key === sort
                              ? order === 'asc'
                                ? ' (ascending)'
                                : ' (descending)'
                              : ''}
                          </button>
                        </th>
                      ),
                    )}
                    <th scope="col">Started</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((p) => (
                    <tr key={p.pid}>
                      <th scope="row">{p.name}</th>
                      <td>{p.pid}</td>
                      <td>{formatPct(p.cpu_pct)}</td>
                      <td>{formatBytes(p.mem_bytes)}</td>
                      <td>
                        {p.started_at
                          ? p.started_at.slice(0, 19).replace('T', ' ') + ' UTC'
                          : NOT_AVAILABLE}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          )}
          <nav className={styles.pager} aria-label="Process list pages">
            <button
              type="button"
              disabled={cursors.length === 0}
              onClick={() => setCursors((c) => c.slice(0, -1))}
            >
              Previous
            </button>
            <span>Page {cursors.length + 1}</span>
            <button
              type="button"
              disabled={!view.next_cursor}
              onClick={() => {
                const next = view.next_cursor;
                if (next) setCursors((c) => [...c, next]);
              }}
            >
              Next
            </button>
          </nav>
        </>
      ) : null}
    </>
  );
}

export function MachineProcesses() {
  const { ip } = useSelectedMachine();
  const router = useRouter();
  const pathname = usePathname();
  const view = parseView(useSearchParams().get('view'));
  const choose = (next: View) =>
    router.replace(next === 'top' ? pathname : `${pathname}?view=${next}`, {
      scroll: false,
    });

  return (
    <section aria-labelledby="processes-heading">
      <h1 id="processes-heading">Processes of {ip}</h1>
      <div role="group" aria-label="Process view" className={styles.views}>
        <button
          type="button"
          aria-pressed={view === 'top'}
          onClick={() => choose('top')}
        >
          Top processes
        </button>
        <button
          type="button"
          aria-pressed={view === 'all'}
          onClick={() => choose('all')}
        >
          All processes
        </button>
      </div>
      <PrivacyNote />
      {view === 'top' ? <TopProcesses ip={ip} /> : <Inventory ip={ip} />}
    </section>
  );
}

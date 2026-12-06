'use client';

// The machine inventory (E8-6, design D1): every monitored machine with its derived status and a resource summary.
// The status is derived by the API (offline after 45 s without a heartbeat, stale after 24 h), so the page shows it
// and never recomputes it. A machine is linked by its IP only. The current page is polled every 5 s (paused while the
// tab is hidden); paging uses the API's opaque cursor, kept as a stack so "Previous" needs no extra request shape.
import {
  machineListContract,
  machineListQuerySchema,
} from '@smd/api-contracts';
import type { MachineListItem } from '@smd/api-contracts';
import { encodeIpForPath } from '@smd/validation';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { LATEST_POLL_MS, useApi } from '../../lib/api';
import { formatAgo, useReportLastUpdated } from '../app-shell';
import styles from './machine-inventory.module.css';

type MachineStatus = MachineListItem['status'];
type OsFamily = MachineListItem['os_family'];

// The filter choices come from the contract's own query schema, so the page can never offer a value the API refuses.
const MACHINE_STATUSES = machineListQuerySchema.shape.status.unwrap().options;
const OS_FAMILIES = machineListQuerySchema.shape.os_family.unwrap().options;

const SEARCH_DEBOUNCE_MS = 300;
const PAGE_SIZE = 25;

const STATUS_LABEL: Record<MachineStatus, string> = {
  online: 'Online',
  offline: 'Offline',
  stale: 'Stale',
};
const OS_LABEL: Record<OsFamily, string> = {
  windows: 'Windows',
  linux: 'Linux',
};

/** A status as text first; the colour only repeats it. */
export function StatusBadge({
  status,
  replaced,
}: {
  status: MachineStatus;
  replaced?: boolean;
}) {
  return (
    <span className={`${styles.badge} ${styles[status]}`}>
      {STATUS_LABEL[status]}
      {replaced ? ' (replaced)' : ''}
    </span>
  );
}

/** A percentage, or "n/a" when the machine does not report it. Never a 0 for a missing value. */
function pct(value: number | null): string {
  return value === null ? 'n/a' : `${value.toFixed(1)} %`;
}

function Row({ machine, now }: { machine: MachineListItem; now: number }) {
  const seen = machine.last_heartbeat_at
    ? formatAgo(now, Date.parse(machine.last_heartbeat_at))
    : 'never';
  const { summary } = machine;
  return (
    <tr>
      <th scope="row">
        <Link href={`/machines/${encodeIpForPath(machine.ip)}`}>
          {machine.ip}
        </Link>
      </th>
      <td>{machine.hostname ?? 'unknown'}</td>
      <td>{OS_LABEL[machine.os_family]}</td>
      <td>
        <StatusBadge
          status={machine.status}
          replaced={machine.agent_state === 'moved'}
        />
      </td>
      <td>{seen}</td>
      <td>{pct(summary.cpu_pct)}</td>
      <td>{pct(summary.mem_used_pct)}</td>
      <td>{pct(summary.disk_used_pct_max)}</td>
      <td>{summary.open_alerts}</td>
    </tr>
  );
}

export function MachineInventory() {
  const [searchText, setSearchText] = useState('');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<MachineStatus | ''>('');
  const [os, setOs] = useState<OsFamily | ''>('');
  // The cursors that led to the current page; empty is the first page.
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setTimeout(() => {
      setQ(searchText.trim());
      setCursors([]);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchText]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const cursor = cursors[cursors.length - 1];
  const query = useMemo(
    () => ({
      limit: PAGE_SIZE,
      ...(q ? { q } : {}),
      ...(status ? { status } : {}),
      ...(os ? { os_family: os } : {}),
      ...(cursor ? { cursor } : {}),
    }),
    [q, status, os, cursor],
  );
  const { data, error, isLoading, mutate } = useApi(
    machineListContract,
    { query },
    { pollMs: LATEST_POLL_MS },
  );

  // The page is as fresh as its newest sample, falling back to the newest heartbeat.
  const newest = useMemo(() => {
    const times = (data?.items ?? []).flatMap((m) =>
      [m.last_sample_at, m.last_heartbeat_at].flatMap((t) =>
        t ? [Date.parse(t)] : [],
      ),
    );
    return times.length === 0 ? null : Math.max(...times);
  }, [data]);
  useReportLastUpdated(newest);

  const filtered = q !== '' || status !== '' || os !== '';
  const items = data?.items ?? [];

  return (
    <section aria-labelledby="inventory-heading">
      <h1 id="inventory-heading">Machines</h1>

      <form
        className={styles.filters}
        role="search"
        onSubmit={(event) => event.preventDefault()}
      >
        <label>
          Search by IP or hostname
          <input
            type="search"
            value={searchText}
            maxLength={64}
            onChange={(event) => setSearchText(event.target.value)}
          />
        </label>
        <label>
          Status
          <select
            value={status}
            onChange={(event) => {
              setStatus(event.target.value as MachineStatus | '');
              setCursors([]);
            }}
          >
            <option value="">All</option>
            {MACHINE_STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Operating system
          <select
            value={os}
            onChange={(event) => {
              setOs(event.target.value as OsFamily | '');
              setCursors([]);
            }}
          >
            <option value="">All</option>
            {OS_FAMILIES.map((o) => (
              <option key={o} value={o}>
                {OS_LABEL[o]}
              </option>
            ))}
          </select>
        </label>
      </form>

      {error ? (
        <div role="alert" className={styles.error}>
          <p>
            Could not load the machine list: {error.message}
            {error.requestId ? ` (request id ${error.requestId})` : ''}
          </p>
          <button type="button" onClick={() => void mutate()}>
            Try again
          </button>
        </div>
      ) : null}

      {isLoading ? <p role="status">Loading machines…</p> : null}

      {!isLoading && !error && items.length === 0 ? (
        <p role="status">
          {filtered
            ? 'No machine matches these filters.'
            : 'No machines yet. Machines appear here after an agent is enrolled.'}
        </p>
      ) : null}

      {items.length > 0 ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className={styles.visuallyHidden}>
              Monitored machines
            </caption>
            <thead>
              <tr>
                <th scope="col">IP address</th>
                <th scope="col">Hostname</th>
                <th scope="col">OS</th>
                <th scope="col">Status</th>
                <th scope="col">Last seen</th>
                <th scope="col">CPU</th>
                <th scope="col">Memory</th>
                <th scope="col">Disk (fullest)</th>
                <th scope="col">Open alerts</th>
              </tr>
            </thead>
            <tbody>
              {items.map((machine) => (
                <Row key={machine.ip} machine={machine} now={now} />
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <nav className={styles.pager} aria-label="Machine list pages">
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
          disabled={!data?.next_cursor}
          onClick={() => {
            const next = data?.next_cursor;
            if (next) setCursors((c) => [...c, next]);
          }}
        >
          Next
        </button>
      </nav>
    </section>
  );
}

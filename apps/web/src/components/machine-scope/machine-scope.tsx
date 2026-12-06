'use client';

// Everything under `/machines/[ip]` (E8-7). The URL is the only source of the selected machine (design D7): this
// component reads the `[ip]` segment, validates it, loads the machine record (D2, polled) and gives the pages below
// the machine through `useSelectedMachine`. An invalid address, an IPv6 address (not served in release 1) and an
// unknown machine each get their own page and make no further request. Every request below is keyed by its IP path
// parameter (`useApi`), so switching machines can never show the previous machine's data.
import { machineDetailContract } from '@smd/api-contracts';
import type { MachineDetail } from '@smd/api-contracts';
import { encodeIpForPath } from '@smd/validation';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import { LATEST_POLL_MS, useApi } from '../../lib/api';
import { parseMachineSegment } from '../app-shell/machine-path';
import styles from './machine-scope.module.css';

interface SelectedMachine {
  readonly ip: string;
  readonly machine: MachineDetail;
}

const SelectedMachineContext = createContext<SelectedMachine | null>(null);

/** The machine of the current URL. Only valid below `MachineScope`. */
export function useSelectedMachine(): SelectedMachine {
  const value = useContext(SelectedMachineContext);
  if (value === null) {
    throw new Error('useSelectedMachine needs a MachineScope above it.');
  }
  return value;
}

/** A notice when the record no longer receives data from a live agent, so old data is never read as current. */
export function MachineNotice({ machine }: { machine: MachineDetail }) {
  if (machine.agent_state === 'moved') {
    return (
      <p role="status" className={styles.notice}>
        <strong>Replaced.</strong> The agent of this record now reports as{' '}
        {machine.replaced_by_ip ? (
          <Link href={`/machines/${encodeIpForPath(machine.replaced_by_ip)}`}>
            {machine.replaced_by_ip}
          </Link>
        ) : (
          'another address'
        )}
        . The data below is history only.
      </p>
    );
  }
  if (machine.agent_state === 'revoked') {
    return (
      <p role="status" className={styles.notice}>
        <strong>Agent revoked.</strong> No new data arrives for this record.
      </p>
    );
  }
  if (machine.status === 'stale') {
    return (
      <p role="status" className={styles.notice}>
        <strong>Stale.</strong> This machine has sent nothing for over 24 hours;
        the data below is old.
      </p>
    );
  }
  return null;
}

function Problem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles.problem}>
      <h1>{title}</h1>
      {children}
      <p>
        <Link href="/">Back to the machine list</Link>
      </p>
    </section>
  );
}

function Loaded({ ip, children }: { ip: string; children: ReactNode }) {
  const { data, error, isLoading, mutate } = useApi(
    machineDetailContract,
    { params: { ip } },
    { pollMs: LATEST_POLL_MS },
  );

  if (error && !data) {
    if (error.code === 'machine_not_found' || error.status === 404) {
      return (
        <Problem title="Machine not found">
          <p>No machine is registered with the address {ip}.</p>
        </Problem>
      );
    }
    return (
      <div role="alert" className={styles.problem}>
        <p>
          Could not load machine {ip}: {error.message}
          {error.requestId ? ` (request id ${error.requestId})` : ''}
        </p>
        <button type="button" onClick={() => void mutate()}>
          Try again
        </button>
      </div>
    );
  }
  if (isLoading || !data) return <p role="status">Loading machine {ip}…</p>;

  return (
    <SelectedMachineContext.Provider value={{ ip, machine: data }}>
      <MachineNotice machine={data} />
      {children}
    </SelectedMachineContext.Provider>
  );
}

export function MachineScope({ children }: { children: ReactNode }) {
  const params = useParams<{ ip?: string | string[] }>();
  const raw = Array.isArray(params.ip) ? params.ip[0] : params.ip;
  const segment = parseMachineSegment(raw ?? '');

  if (segment.kind === 'invalid') {
    return (
      <Problem title="Invalid address">
        <p>The address in this link is not a valid IP address.</p>
      </Problem>
    );
  }
  if (segment.kind === 'ipv6') {
    return (
      <Problem title="Unsupported address">
        <p>
          {segment.ip} is an IPv6 address. Only IPv4 machines are monitored in
          this release.
        </p>
      </Problem>
    );
  }
  // The key resets the whole subtree when the machine changes.
  return (
    <Loaded key={segment.ip} ip={segment.ip}>
      {children}
    </Loaded>
  );
}

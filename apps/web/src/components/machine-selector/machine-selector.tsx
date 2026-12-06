'use client';

// The machine selector of the top bar (E8-7, design D7): search machines by IP or hostname and jump to the same page of
// another machine. It only reads and links: the choice is the URL, nothing is stored. The list is requested only while
// the selector is open.
import { machineListContract } from '@smd/api-contracts';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../lib/api';
import { machinePathFor } from '../app-shell/machine-path';
import styles from './machine-selector.module.css';

const DEBOUNCE_MS = 250;
const RESULT_LIMIT = 10;

export function MachineSelector() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [q, setQ] = useState('');

  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);
  // Choosing a machine navigates, so the selector closes with the page.
  useEffect(() => setOpen(false), [pathname]);

  const query = useMemo(
    () => ({ limit: RESULT_LIMIT, ...(q ? { q } : {}) }),
    [q],
  );
  const { data, error, isLoading } = useApi(
    machineListContract,
    open ? { query } : null,
  );

  return (
    <div className={styles.selector}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls="machine-selector-panel"
        onClick={() => setOpen((value) => !value)}
      >
        Switch machine
      </button>
      {open ? (
        <div id="machine-selector-panel" className={styles.panel}>
          <label>
            Search by IP or hostname
            <input
              type="search"
              value={text}
              maxLength={64}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          {error ? (
            <p role="alert">Could not load machines: {error.message}</p>
          ) : null}
          {isLoading ? <p role="status">Loading…</p> : null}
          {data && data.items.length === 0 ? (
            <p role="status">No machine found.</p>
          ) : null}
          {data && data.items.length > 0 ? (
            <ul aria-label="Machines" className={styles.list}>
              {data.items.map((machine) => (
                <li key={machine.ip}>
                  <Link href={machinePathFor(pathname, machine.ip)}>
                    {machine.ip}
                    {machine.hostname ? ` (${machine.hostname})` : ''}
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

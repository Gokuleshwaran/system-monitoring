'use client';

// The audit log (E8-17, M8): who did what, from where, newest first. It holds no secrets (the API refuses to store
// them), shows the request id so an event can be matched to the API log, and opens each event to its details. Filters
// combine; a malformed action or address is not sent. The time window of M8 (`from`, `to`) is not offered here.
import {
  auditEventSchema,
  AUDIT_ACTOR_TYPES,
  listAuditEventsContract,
} from '@smd/api-contracts';
import { parseMachineIp } from '@smd/validation';
import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../lib/api';
import { evidenceRows } from '../alerts/evidence';
import styles from './admin.module.css';
import { failureText } from './failure';
import { useCursorPaging } from './use-cursor-paging';

const PAGE_SIZE = 50;
const DEBOUNCE_MS = 300;
const utc = (iso: string) => `${iso.slice(0, 19).replace('T', ' ')} UTC`;
const shortId = (id: string | null) => (id ? id.slice(0, 8) : null);

export function AuditPage() {
  const [action, setAction] = useState('');
  const [machine, setMachine] = useState('');
  const [actor, setActor] = useState('');
  const [debounced, setDebounced] = useState({ action: '', machine: '' });
  useEffect(() => {
    const timer = setTimeout(
      () => setDebounced({ action: action.trim(), machine: machine.trim() }),
      DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [action, machine]);

  const validAction =
    debounced.action !== '' &&
    auditEventSchema.shape.action.safeParse(debounced.action).success;
  const ip = parseMachineIp(debounced.machine);
  const paging = useCursorPaging(
    `${debounced.action}|${debounced.machine}|${actor}`,
  );
  const query = useMemo(
    () => ({
      limit: PAGE_SIZE,
      cursor: paging.cursor,
      action: validAction ? debounced.action : undefined,
      machine_ip: ip.ok ? ip.ip : undefined,
      actor_type: actor || undefined,
    }),
    [
      paging.cursor,
      validAction,
      debounced.action,
      ip.ok,
      ip.ok ? ip.ip : null,
      actor,
    ],
  );
  const { data, error, isLoading, mutate } = useApi(listAuditEventsContract, {
    query,
  });

  return (
    <section aria-labelledby="audit-heading">
      <h1 id="audit-heading">Audit log</h1>
      <div className={styles.filters} role="search">
        <label>
          Action
          <input
            value={action}
            placeholder="agent.enrolled"
            maxLength={64}
            onChange={(e) => setAction(e.target.value)}
          />
        </label>
        <label>
          Machine IP
          <input
            value={machine}
            maxLength={45}
            onChange={(e) => setMachine(e.target.value)}
          />
        </label>
        <label>
          Actor
          <select value={actor} onChange={(e) => setActor(e.target.value)}>
            <option value="">All</option>
            {AUDIT_ACTOR_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
      </div>
      {debounced.action !== '' && !validAction ? (
        <p className={styles.muted}>
          The action filter is not sent: an action looks like agent.enrolled.
        </p>
      ) : null}
      {debounced.machine !== '' && !ip.ok ? (
        <p className={styles.muted}>
          The machine filter is not sent: it is not an IPv4 address.
        </p>
      ) : null}

      {error ? (
        <div role="alert" className={styles.problem}>
          <p>{failureText('Could not load the audit log', error)}</p>
          <button type="button" onClick={() => void mutate()}>
            Try again
          </button>
        </div>
      ) : null}
      {isLoading && !data ? <p role="status">Loading the audit log…</p> : null}
      {data && data.items.length === 0 ? (
        <p role="status">No events match these filters.</p>
      ) : null}

      {data && data.items.length > 0 ? (
        <ul aria-label="Audit events" style={{ listStyle: 'none', padding: 0 }}>
          {data.items.map((event) => (
            <li key={event.id} className={styles.card}>
              <details>
                <summary>
                  {utc(event.occurred_at)} <strong>{event.action}</strong>, by{' '}
                  {event.actor_type}
                  {shortId(event.actor_user_id ?? event.actor_agent_id)
                    ? ` ${shortId(event.actor_user_id ?? event.actor_agent_id)}`
                    : ''}
                  {event.machine_ip ? ` on ${event.machine_ip}` : ''}
                </summary>
                <p className={styles.muted}>
                  Request id: {event.request_id ?? 'n/a'}
                </p>
                {event.details && Object.keys(event.details).length > 0 ? (
                  <dl>
                    {evidenceRows(event.details).map(([label, value]) => (
                      <div key={label}>
                        <dt>{label}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p>No further details.</p>
                )}
              </details>
            </li>
          ))}
        </ul>
      ) : null}

      <nav className={styles.pager} aria-label="Audit log pages">
        <button
          type="button"
          disabled={paging.onPrevious === null}
          onClick={() => paging.onPrevious?.()}
        >
          Previous
        </button>
        <span>Page {paging.page}</span>
        <button
          type="button"
          disabled={paging.next(data?.next_cursor) === null}
          onClick={() => paging.next(data?.next_cursor)?.()}
        >
          Next
        </button>
      </nav>
    </section>
  );
}

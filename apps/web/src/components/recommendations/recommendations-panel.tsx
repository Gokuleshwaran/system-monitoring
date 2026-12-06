'use client';

// The recommendation list shared by the all-machines page (D10) and one machine (D11) (E8-15). A recommendation is
// advice from a transparent rule, always with the values that triggered it (evidence). It is advisory only: there is no
// button that changes a host (CLAUDE.md section 6). "Current" shows unresolved ones, "Resolved" is the history.
import type { Recommendation } from '@smd/api-contracts';
import { recommendationsContract } from '@smd/api-contracts';
import { encodeIpForPath } from '@smd/validation';
import Link from 'next/link';
import type { SWRResponse } from 'swr';
import type { ApiProblem, ResponseOf } from '../../lib/api';
import { formatAgo } from '../app-shell';
import { evidenceRows } from '../alerts/evidence';
import styles from './recommendations.module.css';

export type RecommendationState = 'current' | 'resolved' | 'all';
export const STATE_OPTIONS: readonly {
  value: RecommendationState;
  label: string;
}[] = [
  { value: 'current', label: 'Current' },
  { value: 'resolved', label: 'Resolved (history)' },
  { value: 'all', label: 'All' },
];

export function parseState(value: string | null): RecommendationState {
  return value === 'resolved' || value === 'all' ? value : 'current';
}

/** The `resolved` query value of a state: unset for "all". */
export function resolvedQuery(
  state: RecommendationState,
): 'true' | 'false' | undefined {
  return state === 'all' ? undefined : state === 'resolved' ? 'true' : 'false';
}

export type RecommendationsResult = Pick<
  SWRResponse<ResponseOf<typeof recommendationsContract>, ApiProblem>,
  'data' | 'error' | 'isLoading' | 'mutate'
>;

const utc = (iso: string) => `${iso.slice(0, 19).replace('T', ' ')} UTC`;

function Item({
  item,
  showMachine,
}: {
  item: Recommendation;
  showMachine: boolean;
}) {
  const machine = `/machines/${encodeIpForPath(item.machine_ip)}`;
  return (
    <li className={styles.item}>
      <details>
        <summary>
          <strong>{item.title}</strong>
          {showMachine ? ` on ${item.machine_ip}` : ''} —{' '}
          <span>{item.resolved_at ? 'resolved' : 'current'}</span>, created{' '}
          {formatAgo(Date.now(), Date.parse(item.created_at))}
        </summary>
        {item.detail ? <p>{item.detail}</p> : null}
        <h4>Values behind it</h4>
        <dl className={styles.facts}>
          {evidenceRows(item.evidence).map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <h4>History</h4>
        <ul>
          <li>Created {utc(item.created_at)}</li>
          {item.resolved_at ? <li>Resolved {utc(item.resolved_at)}</li> : null}
        </ul>
        <p>
          Rule {item.rule_key}
          {item.alert_id === null
            ? '. No alert triggered it.'
            : `, triggered by alert ${item.alert_id}. `}
          {item.alert_id === null ? null : (
            <Link href={`${machine}/alerts?status=cleared`}>
              See the alerts of this machine
            </Link>
          )}
        </p>
        <p>
          <Link href={machine}>Open machine {item.machine_ip}</Link>
        </p>
      </details>
    </li>
  );
}

export function RecommendationsPanel({
  title,
  state,
  onState,
  showMachine,
  result,
  page,
  onPrevious,
  onNext,
}: {
  title: string;
  state: RecommendationState;
  onState: (next: RecommendationState) => void;
  showMachine: boolean;
  result: RecommendationsResult;
  page: number;
  onPrevious: (() => void) | null;
  onNext: (() => void) | null;
}) {
  const { data, error, isLoading, mutate } = result;
  const items = data?.items ?? [];
  return (
    <section aria-labelledby="recommendations-heading">
      <h1 id="recommendations-heading">{title}</h1>
      <p className={styles.note}>
        These suggestions are advice only. This system never changes a machine,
        stops a process or deletes a file.
      </p>

      <label className={styles.filter}>
        Show
        <select
          value={state}
          onChange={(e) => onState(parseState(e.target.value))}
        >
          {STATE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>

      {error ? (
        <div role="alert" className={styles.problem}>
          <p>
            Could not load the recommendations: {error.message}
            {error.requestId ? ` (request id ${error.requestId})` : ''}
          </p>
          <button type="button" onClick={() => void mutate()}>
            Try again
          </button>
        </div>
      ) : null}

      {isLoading && !data ? (
        <p role="status">Loading the recommendations…</p>
      ) : null}
      {data && items.length === 0 ? (
        <p role="status">
          {state === 'resolved'
            ? 'No resolved recommendations yet.'
            : 'No recommendations. Nothing needs attention.'}
        </p>
      ) : null}

      {items.length > 0 ? (
        <ul className={styles.list} aria-label="Recommendations">
          {items.map((item) => (
            <Item key={item.id} item={item} showMachine={showMachine} />
          ))}
        </ul>
      ) : null}

      <nav className={styles.pager} aria-label="Recommendation list pages">
        <button
          type="button"
          disabled={onPrevious === null}
          onClick={() => onPrevious?.()}
        >
          Previous
        </button>
        <span>Page {page}</span>
        <button
          type="button"
          disabled={onNext === null}
          onClick={() => onNext?.()}
        >
          Next
        </button>
      </nav>
    </section>
  );
}

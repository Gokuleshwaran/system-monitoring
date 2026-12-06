'use client';

// The alert list shared by the all-machines page (D7) and the page of one machine (D8) (E8-14). Filters live in the
// URL; the cursor of the page does not (it expires). Every alert opens a detail with the values that triggered it, the
// timeline and the current thresholds of its rule. Acknowledge (D9) is the only action; it is shown to admins only,
// and the API enforces the role again. There is no mute or escalation. Alerts are in-app only.
import {
  acknowledgeAlertContract,
  alertRulesContract,
  alertsContract,
  alertsQuerySchema,
} from '@smd/api-contracts';
import type { Alert, AlertRule } from '@smd/api-contracts';
import { encodeIpForPath } from '@smd/validation';
import Link from 'next/link';
import { useState } from 'react';
import type { SWRResponse } from 'swr';
import { useApi, useApiClient, isApiProblem } from '../../lib/api';
import type { ApiProblem, ResponseOf } from '../../lib/api';
import { useCurrentMe } from '../../lib/auth';
import { formatAgo } from '../app-shell';
import { formatNumber } from '../machine-overview/format';
import { evidenceRows } from './evidence';
import styles from './alerts.module.css';

export const STATUS_FILTERS = alertsQuerySchema.shape.status.unwrap().options;
export const SEVERITY_FILTERS =
  alertsQuerySchema.shape.severity.unwrap().options;

const STATUS_TEXT: Readonly<Record<string, string>> = {
  active: 'Active (open and acknowledged)',
  open: 'Open',
  acknowledged: 'Acknowledged',
  cleared: 'Cleared',
};

export interface AlertFilters {
  readonly status: string;
  readonly severity: string;
  readonly rule: string;
  readonly machine: string;
}

export type AlertsResult = Pick<
  SWRResponse<ResponseOf<typeof alertsContract>, ApiProblem>,
  'data' | 'error' | 'isLoading' | 'mutate'
>;

function ruleLine(rule: AlertRule | undefined): string {
  if (!rule) return 'Not available';
  const parts = [
    `warning ${formatNumber(rule.warning_threshold)}`,
    `critical ${formatNumber(rule.critical_threshold)}`,
  ];
  if (rule.window_seconds > 0) parts.push(`sustained ${rule.window_seconds} s`);
  return parts.join(', ');
}

function AlertDetail({
  alert,
  rule,
}: {
  alert: Alert;
  rule: AlertRule | undefined;
}) {
  return (
    <div className={styles.detail}>
      <h4>Values that triggered it</h4>
      <dl className={styles.facts}>
        {evidenceRows(alert.evidence).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <h4>Rule</h4>
      <p>
        {alert.rule_key}: current thresholds {ruleLine(rule)}.
        {alert.subject ? ` Subject: ${alert.subject}.` : ''}
      </p>
      <h4>Timeline</h4>
      <ul>
        <li>Opened {alert.opened_at.slice(0, 19).replace('T', ' ')} UTC</li>
        {alert.acknowledged_at ? (
          <li>
            Acknowledged {alert.acknowledged_at.slice(0, 19).replace('T', ' ')}{' '}
            UTC
            {alert.acknowledged_by
              ? ` by ${alert.acknowledged_by.display_name ?? 'a user'}`
              : ''}
          </li>
        ) : null}
        {alert.cleared_at ? (
          <li>Cleared {alert.cleared_at.slice(0, 19).replace('T', ' ')} UTC</li>
        ) : null}
      </ul>
    </div>
  );
}

function AcknowledgeButton({
  alert,
  onDone,
}: {
  alert: Alert;
  onDone: () => void;
}) {
  const client = useApiClient();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const acknowledge = async () => {
    setPending(true);
    setFailure(null);
    try {
      await client.request(acknowledgeAlertContract, {
        params: { ip: alert.machine_ip, alert_id: alert.id },
      });
      onDone();
    } catch (error) {
      const id =
        isApiProblem(error) && error.requestId
          ? ` (request id ${error.requestId})`
          : '';
      setFailure(
        isApiProblem(error) && error.code === 'alert_already_cleared'
          ? `This alert has already cleared${id}.`
          : `Could not acknowledge: ${error instanceof Error ? error.message : 'unknown error'}${id}`,
      );
      // A cleared alert changed on the server: show its real state.
      if (isApiProblem(error) && error.code === 'alert_already_cleared')
        onDone();
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <button
        type="button"
        disabled={pending}
        onClick={() => void acknowledge()}
      >
        {pending ? 'Acknowledging…' : 'Acknowledge'}
      </button>
      {failure ? <span role="alert"> {failure}</span> : null}
    </>
  );
}

export function AlertsPanel({
  title,
  filters,
  onFilter,
  showMachine,
  result,
  page,
  onPrevious,
  onNext,
}: {
  title: string;
  filters: AlertFilters;
  onFilter: (patch: Partial<AlertFilters>) => void;
  /** The all-machines list shows and filters by machine; the machine page does not. */
  showMachine: boolean;
  result: AlertsResult;
  page: number;
  onPrevious: (() => void) | null;
  onNext: (() => void) | null;
}) {
  const me = useCurrentMe();
  const { data, error, isLoading, mutate } = result;
  const rules = useApi(alertRulesContract, {});
  const ruleOf = (key: string) =>
    rules.data?.items.find((r) => r.rule_key === key);
  const items = data?.items ?? [];

  return (
    <section aria-labelledby="alerts-heading">
      <h1 id="alerts-heading">{title}</h1>

      <form
        className={styles.filters}
        role="search"
        onSubmit={(e) => e.preventDefault()}
      >
        <label>
          State
          <select
            value={filters.status}
            onChange={(e) => onFilter({ status: e.target.value })}
          >
            {STATUS_FILTERS.map((s) => (
              <option key={s} value={s}>
                {STATUS_TEXT[s] ?? s}
              </option>
            ))}
          </select>
        </label>
        <label>
          Severity
          <select
            value={filters.severity}
            onChange={(e) => onFilter({ severity: e.target.value })}
          >
            <option value="">All</option>
            {SEVERITY_FILTERS.map((s) => (
              <option key={s} value={s}>
                {s.charAt(0).toUpperCase() + s.slice(1)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Rule
          <input
            type="search"
            value={filters.rule}
            maxLength={64}
            onChange={(e) => onFilter({ rule: e.target.value })}
          />
        </label>
        {showMachine ? (
          <label>
            Machine IP
            <input
              type="search"
              value={filters.machine}
              maxLength={45}
              onChange={(e) => onFilter({ machine: e.target.value })}
            />
          </label>
        ) : null}
      </form>

      {error ? (
        <div role="alert" className={styles.problem}>
          <p>
            Could not load the alerts: {error.message}
            {error.requestId ? ` (request id ${error.requestId})` : ''}
          </p>
          <button type="button" onClick={() => void mutate()}>
            Try again
          </button>
        </div>
      ) : null}

      {isLoading && !data ? <p role="status">Loading the alerts…</p> : null}
      {data && items.length === 0 ? (
        <p role="status">No alerts match these filters.</p>
      ) : null}

      {items.length > 0 ? (
        <ul className={styles.list} aria-label="Alerts">
          {items.map((alert) => (
            <li key={alert.id} className={styles.item}>
              <details>
                <summary>
                  <span className={`${styles.badge} ${styles[alert.severity]}`}>
                    {alert.severity.toUpperCase()}
                  </span>{' '}
                  <strong>{alert.rule_key}</strong>
                  {alert.subject ? ` (${alert.subject})` : ''}
                  {showMachine ? ` on ${alert.machine_ip}` : ''} —{' '}
                  <span>{alert.status}</span>, opened{' '}
                  {formatAgo(Date.now(), Date.parse(alert.opened_at))}
                </summary>
                <AlertDetail alert={alert} rule={ruleOf(alert.rule_key)} />
                <p>
                  <Link href={`/machines/${encodeIpForPath(alert.machine_ip)}`}>
                    Open machine {alert.machine_ip}
                  </Link>
                </p>
              </details>
              {me.role === 'admin' && alert.status === 'open' ? (
                <AcknowledgeButton alert={alert} onDone={() => void mutate()} />
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      <nav className={styles.pager} aria-label="Alert list pages">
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

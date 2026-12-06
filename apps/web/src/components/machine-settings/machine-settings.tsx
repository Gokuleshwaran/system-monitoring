'use client';

// The settings of one machine's agent (E8-16, design D12): agent facts, capabilities, the collection settings the admin
// may change (S1, S2) within the floors and ceilings of the contract, and the alert rules read-only (D12; tuning them is
// not part of this release's design). The whole page is for administrators, because S1 and S2 are admin-only in the
// contract; the route wraps it in `AdminOnly`. A save is "saved" on the server; the agent applies it on its next
// heartbeat, so the page says so instead of claiming it is applied.
import {
  alertRulesContract,
  listAgentsContract,
  machineConfigContract,
  updateMachineConfigContract,
} from '@smd/api-contracts';
import type { MachineConfig } from '@smd/api-contracts';
import { useEffect, useState } from 'react';
import { isApiProblem, useApi, useApiClient } from '../../lib/api';
import { formatAgo } from '../app-shell';
import { formatNumber } from '../machine-overview/format';
import { gpuReason } from '../machine-overview/gpu-panel';
import { useSelectedMachine } from '../machine-scope/machine-scope';
import { buildOverrides, FIELDS, valuesFrom } from './config-form';
import type { FormValues } from './config-form';
import styles from './machine-settings.module.css';
import { ErrorPanel, Skeleton, ScrollRegion } from '../states';

const AGENT_PAGE = 100;

function Facts({ rows }: { rows: readonly (readonly [string, string])[] }) {
  return (
    <dl className={styles.facts}>
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function ConfigForm({
  ip,
  config,
  onSaved,
}: {
  ip: string;
  config: MachineConfig;
  onSaved: (c: MachineConfig) => void;
}) {
  const client = useApiClient();
  const [values, setValues] = useState<FormValues>(() =>
    valuesFrom(config.overrides),
  );
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  // A newer saved version (or a reload) refills the form.
  useEffect(() => setValues(valuesFrom(config.overrides)), [config]);

  const submit = async () => {
    setMessage(null);
    setFailure(null);
    const built = buildOverrides(values);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors({});
    setPending(true);
    try {
      const saved = await client.request(updateMachineConfigContract, {
        params: { ip },
        body: built.overrides,
      });
      onSaved(saved);
      setMessage(
        `Saved as version ${saved.effective_version}. The agent applies it on its next heartbeat.`,
      );
    } catch (error) {
      const id =
        isApiProblem(error) && error.requestId
          ? ` (request id ${error.requestId})`
          : '';
      setFailure(
        `Could not save: ${error instanceof Error ? error.message : 'unknown error'}${id}`,
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      noValidate
    >
      <ScrollRegion label="Collection settings">
        <table className={styles.table}>
          <caption className={styles.hidden}>Collection settings</caption>
          <thead>
            <tr>
              <th scope="col">Setting</th>
              <th scope="col">Current value</th>
              <th scope="col">Override</th>
              <th scope="col">Allowed</th>
            </tr>
          </thead>
          <tbody>
            {FIELDS.map((f) => {
              const id = `cfg-${f.key}`;
              const effective = f.effective(config.effective);
              const error = errors[f.key];
              return (
                <tr key={f.key}>
                  <th scope="row">
                    <label htmlFor={id}>{f.label}</label>
                  </th>
                  <td>
                    {effective === null
                      ? 'default (default-route interface)'
                      : `${effective}${f.unit ? ` ${f.unit}` : ''}`}
                  </td>
                  <td>
                    <input
                      id={id}
                      value={values[f.key] ?? ''}
                      inputMode={f.kind === 'number' ? 'numeric' : 'text'}
                      placeholder="default"
                      aria-invalid={error ? true : undefined}
                      aria-describedby={error ? `${id}-error` : undefined}
                      onChange={(event) =>
                        setValues((v) => ({
                          ...v,
                          [f.key]: event.target.value,
                        }))
                      }
                    />
                    {error ? (
                      <span
                        id={`${id}-error`}
                        role="alert"
                        className={styles.error}
                      >
                        {error}
                      </span>
                    ) : null}
                  </td>
                  <td>
                    {f.min !== null && f.max !== null
                      ? `${f.min} to ${f.max}`
                      : 'an interface name'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </ScrollRegion>
      <p className={styles.muted}>
        Leave a box empty to use the default. Version {config.effective_version}
        {config.updated_at
          ? `, saved ${formatAgo(Date.now(), Date.parse(config.updated_at))}`
          : ', never changed'}
        {config.updated_by?.display_name
          ? ` by ${config.updated_by.display_name}`
          : ''}
        .
      </p>
      <button type="submit" disabled={pending}>
        {pending ? 'Saving…' : 'Save settings'}
      </button>
      {message ? <p role="status">{message}</p> : null}
      {failure ? (
        <p role="alert" className={styles.error}>
          {failure}
        </p>
      ) : null}
    </form>
  );
}

export function MachineSettings() {
  const { ip, machine } = useSelectedMachine();
  const config = useApi(machineConfigContract, { params: { ip } });
  const agents = useApi(listAgentsContract, { query: { limit: AGENT_PAGE } });
  const rules = useApi(alertRulesContract, {});
  const [saved, setSaved] = useState<MachineConfig | null>(null);
  const current = saved ?? config.data;

  const agent = agents.data?.items.find((a) => a.machine_ip === ip);
  const agentVersion = agent
    ? (agent.agent_version ?? 'n/a')
    : agents.data
      ? agents.data.next_cursor
        ? 'not in the first 100 agents (see Agents administration)'
        : 'no active agent on this address'
      : 'loading…';
  const caps = machine.capabilities;

  return (
    <section aria-labelledby="settings-heading">
      <h1 id="settings-heading">Settings of {ip}</h1>

      <section aria-label="Agent" className={styles.card}>
        <h2>Agent</h2>
        <Facts
          rows={[
            ['Status', machine.status],
            [
              'Last heartbeat',
              machine.last_heartbeat_at
                ? formatAgo(Date.now(), Date.parse(machine.last_heartbeat_at))
                : 'never',
            ],
            ['Agent version', agentVersion],
            [
              'Saved configuration version',
              current ? String(current.effective_version) : 'loading…',
            ],
          ]}
        />
      </section>

      <section aria-label="Capabilities" className={styles.card}>
        <h2>Capabilities</h2>
        <Facts
          rows={[
            [
              'GPU',
              caps.gpu_status === 'supported'
                ? `${caps.gpu_vendor ?? 'GPU'} x ${caps.gpu_count ?? 'n/a'}, driver ${caps.gpu_driver_version ?? 'n/a'}`
                : gpuReason(machine).replace('Not available: ', ''),
            ],
            [
              'Load average',
              caps.has_load_average
                ? 'reported'
                : 'not available on this system',
            ],
            [
              'Detected',
              caps.detected_at
                ? formatAgo(Date.now(), Date.parse(caps.detected_at))
                : 'n/a',
            ],
          ]}
        />
      </section>

      <section aria-label="Collection settings" className={styles.card}>
        <h2>Collection settings</h2>
        {config.error ? (
          <ErrorPanel
            title="Could not load the settings"
            error={config.error}
            onRetry={() => void config.mutate()}
          />
        ) : null}
        {config.isLoading && !current ? (
          <Skeleton label="Loading the settings" />
        ) : null}
        {current ? (
          <ConfigForm ip={ip} config={current} onSaved={setSaved} />
        ) : null}
      </section>

      <section aria-label="Alert rules" className={styles.card}>
        <h2>Alert rules (read only)</h2>
        {rules.data ? (
          <ScrollRegion label="Alert rules">
            <table className={styles.table}>
              <caption className={styles.hidden}>Alert rules</caption>
              <thead>
                <tr>
                  <th scope="col">Rule</th>
                  <th scope="col">Warning</th>
                  <th scope="col">Critical</th>
                  <th scope="col">Sustained</th>
                  <th scope="col">Enabled</th>
                </tr>
              </thead>
              <tbody>
                {rules.data.items.map((r) => (
                  <tr key={r.rule_key}>
                    <th scope="row">{r.rule_key}</th>
                    <td>{formatNumber(r.warning_threshold)}</td>
                    <td>{formatNumber(r.critical_threshold)}</td>
                    <td>
                      {r.window_seconds > 0 ? `${r.window_seconds} s` : 'no'}
                    </td>
                    <td>{r.enabled ? 'yes' : 'no'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
        ) : (
          <p role="status">
            {rules.error
              ? 'Could not load the alert rules.'
              : 'Loading the alert rules…'}
          </p>
        )}
      </section>
    </section>
  );
}

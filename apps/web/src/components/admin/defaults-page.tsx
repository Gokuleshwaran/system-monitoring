'use client';

// The default agent settings (E8-17, S3 and S4): what an agent uses when its machine has no override. Every value is
// required and kept within the floors and ceilings of the contract (the same table as the machine settings). A save is
// applied by each agent on its next heartbeat; a machine override still wins over these defaults.
import {
  defaultConfigContract,
  updateDefaultConfigContract,
} from '@smd/api-contracts';
import type { DefaultConfig } from '@smd/api-contracts';
import { useEffect, useState } from 'react';
import { useApi, useApiClient } from '../../lib/api';
import { formatAgo } from '../app-shell';
import {
  buildFullConfig,
  FIELDS,
  valuesFromConfig,
} from '../machine-settings/config-form';
import type { FormValues } from '../machine-settings/config-form';
import styles from './admin.module.css';
import { failureText } from './failure';

function DefaultsForm({
  current,
  onSaved,
}: {
  current: DefaultConfig;
  onSaved: (c: DefaultConfig) => void;
}) {
  const client = useApiClient();
  const [values, setValues] = useState<FormValues>(() =>
    valuesFromConfig(current.config),
  );
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => setValues(valuesFromConfig(current.config)), [current]);

  const submit = async () => {
    setMessage(null);
    setFailure(null);
    const built = buildFullConfig(values);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors({});
    setPending(true);
    try {
      const saved = await client.request(updateDefaultConfigContract, {
        body: built.config,
      });
      onSaved(saved);
      setMessage(
        `Saved as version ${saved.config_version}. Agents apply it on their next heartbeat.`,
      );
    } catch (error) {
      setFailure(failureText('Could not save', error));
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className={styles.hidden}>Default settings</caption>
          <thead>
            <tr>
              <th scope="col">Setting</th>
              <th scope="col">Value</th>
              <th scope="col">Allowed</th>
            </tr>
          </thead>
          <tbody>
            {FIELDS.map((f) => {
              const id = `def-${f.key}`;
              const error = errors[f.key];
              return (
                <tr key={f.key}>
                  <th scope="row">
                    <label htmlFor={id}>{f.label}</label>
                    {f.unit ? (
                      <span className={styles.muted}> ({f.unit})</span>
                    ) : null}
                  </th>
                  <td>
                    <input
                      id={id}
                      value={values[f.key] ?? ''}
                      inputMode={f.kind === 'number' ? 'numeric' : 'text'}
                      placeholder={
                        f.kind === 'text'
                          ? 'default-route interface'
                          : undefined
                      }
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
                        {' '}
                        {error}
                      </span>
                    ) : null}
                  </td>
                  <td>
                    {f.min !== null && f.max !== null
                      ? `${f.min} to ${f.max}`
                      : 'an interface name, or empty'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className={styles.muted}>
        Version {current.config_version}
        {current.updated_at
          ? `, saved ${formatAgo(Date.now(), Date.parse(current.updated_at))}`
          : ', never changed'}
        {current.updated_by?.display_name
          ? ` by ${current.updated_by.display_name}`
          : ''}
        .
      </p>
      <button type="submit" disabled={pending}>
        {pending ? 'Saving…' : 'Save defaults'}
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

export function DefaultsPage() {
  const { data, error, isLoading, mutate } = useApi(defaultConfigContract, {});
  const [saved, setSaved] = useState<DefaultConfig | null>(null);
  const current = saved ?? data;
  return (
    <section aria-labelledby="defaults-heading">
      <h1 id="defaults-heading">Default agent settings</h1>
      <p className={styles.muted}>
        These apply to every agent that has no setting of its own. A setting on
        a machine wins.
      </p>
      {error ? (
        <div role="alert" className={styles.problem}>
          <p>{failureText('Could not load the defaults', error)}</p>
          <button type="button" onClick={() => void mutate()}>
            Try again
          </button>
        </div>
      ) : null}
      {isLoading && !current ? (
        <p role="status">Loading the defaults…</p>
      ) : null}
      {current ? <DefaultsForm current={current} onSaved={setSaved} /> : null}
    </section>
  );
}

'use client';

// Enrollment tokens (E8-17, M1 to M3): create one (expiry, label and the network it is bound to), see it once with a
// copy button, list the tokens and revoke an unused one after confirmation. The token value is never listed again, and
// it is not kept anywhere but the component state while the admin reads it.
import {
  issueTokenContract,
  issueTokenRequestSchema,
  listTokensContract,
  revokeTokenContract,
  TOKEN_EXPIRY_HOURS,
} from '@smd/api-contracts';
import type {
  EnrollmentTokenItem,
  IssueTokenResponse,
} from '@smd/api-contracts';
import { useState } from 'react';
import { useApi, useApiClient } from '../../lib/api';
import { formatAgo } from '../app-shell';
import styles from './admin.module.css';
import { ConfirmDialog } from './confirm-dialog';
import { failureText } from './failure';
import { SecretOnce } from './secret-once';
import { useCursorPaging } from './use-cursor-paging';

const PAGE_SIZE = 25;
const STATUSES = ['valid', 'used', 'expired'] as const;
const utc = (iso: string) => `${iso.slice(0, 19).replace('T', ' ')} UTC`;

function CreateToken() {
  const client = useApiClient();
  const [hours, setHours] = useState(String(TOKEN_EXPIRY_HOURS.default));
  const [label, setLabel] = useState('');
  const [cidr, setCidr] = useState('');
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssueTokenResponse | null>(null);

  const submit = async () => {
    setFailure(null);
    const parsed = issueTokenRequestSchema.safeParse({
      expires_in_hours: /^\d+$/.test(hours.trim()) ? Number(hours) : Number.NaN,
      ...(label.trim() ? { label: label.trim() } : {}),
      bound_cidr: cidr.trim(),
    });
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form');
        next[key] ??=
          key === 'expires_in_hours'
            ? `Enter whole hours from ${TOKEN_EXPIRY_HOURS.min} to ${TOKEN_EXPIRY_HOURS.max}.`
            : issue.message;
      }
      setErrors(next);
      return;
    }
    setErrors({});
    setPending(true);
    try {
      setIssued(
        await client.request(issueTokenContract, { body: parsed.data }),
      );
    } catch (error) {
      setFailure(failureText('Could not create the token', error));
    } finally {
      setPending(false);
    }
  };

  return (
    <section aria-label="Create a token" className={styles.card}>
      <h2>Create an enrollment token</h2>
      <form
        className={styles.form}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className={styles.field}>
          <label htmlFor="token-hours">Valid for (hours)</label>
          <input
            id="token-hours"
            value={hours}
            inputMode="numeric"
            onChange={(e) => setHours(e.target.value)}
            aria-invalid={errors['expires_in_hours'] ? true : undefined}
          />
          {errors['expires_in_hours'] ? (
            <span role="alert" className={styles.error}>
              {errors['expires_in_hours']}
            </span>
          ) : null}
        </div>
        <label>
          Label (optional)
          <input
            value={label}
            maxLength={100}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        <div className={styles.field}>
          <label htmlFor="token-cidr">Network the agent may use</label>
          <input
            id="token-cidr"
            value={cidr}
            placeholder="192.0.2.0/24"
            onChange={(e) => setCidr(e.target.value)}
            aria-invalid={errors['bound_cidr'] ? true : undefined}
          />
          {errors['bound_cidr'] ? (
            <span role="alert" className={styles.error}>
              {errors['bound_cidr']}
            </span>
          ) : null}
        </div>
        <button type="submit" disabled={pending}>
          {pending ? 'Creating…' : 'Create token'}
        </button>
      </form>
      {failure ? (
        <p role="alert" className={styles.error}>
          {failure}
        </p>
      ) : null}
      {issued ? (
        <SecretOnce
          label="Enrollment token"
          secret={issued.token}
          note={`Valid until ${utc(issued.expires_at)} for addresses in ${issued.bound_cidr}. Give it to the agent installer as a protected file or secret, never on a command line. It cannot be shown again.`}
          onDismiss={() => setIssued(null)}
        />
      ) : null}
    </section>
  );
}

function TokenTable({
  items,
  onRevoke,
}: {
  items: readonly EnrollmentTokenItem[];
  onRevoke: (t: EnrollmentTokenItem) => void;
}) {
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <caption className={styles.hidden}>Enrollment tokens</caption>
        <thead>
          <tr>
            <th scope="col">Label</th>
            <th scope="col">State</th>
            <th scope="col">Network</th>
            <th scope="col">Created</th>
            <th scope="col">Expires</th>
            <th scope="col">Created by</th>
            <th scope="col">Action</th>
          </tr>
        </thead>
        <tbody>
          {items.map((t) => (
            <tr key={t.id}>
              <th scope="row">{t.label ?? 'no label'}</th>
              <td>{t.status}</td>
              <td>{t.bound_cidr ?? 'n/a'}</td>
              <td>{formatAgo(Date.now(), Date.parse(t.created_at))}</td>
              <td>{utc(t.expires_at)}</td>
              <td>{t.created_by.display_name ?? 'a user'}</td>
              <td>
                {t.status === 'valid' ? (
                  <button type="button" onClick={() => onRevoke(t)}>
                    Revoke
                  </button>
                ) : (
                  'none'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function TokensPage() {
  const client = useApiClient();
  const [status, setStatus] = useState('');
  const paging = useCursorPaging(status);
  const { data, error, isLoading, mutate } = useApi(listTokensContract, {
    query: {
      status: status || undefined,
      limit: PAGE_SIZE,
      cursor: paging.cursor,
    },
  });
  const [revoking, setRevoking] = useState<EnrollmentTokenItem | null>(null);

  return (
    <section aria-labelledby="tokens-heading">
      <h1 id="tokens-heading">Enrollment tokens</h1>
      <CreateToken />

      <section aria-label="Tokens" className={styles.card}>
        <h2>Tokens</h2>
        <div className={styles.filters}>
          <label>
            State
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error ? (
          <div role="alert" className={styles.problem}>
            <p>{failureText('Could not load the tokens', error)}</p>
            <button type="button" onClick={() => void mutate()}>
              Try again
            </button>
          </div>
        ) : null}
        {isLoading && !data ? <p role="status">Loading the tokens…</p> : null}
        {data && data.items.length === 0 ? (
          <p role="status">No tokens.</p>
        ) : null}
        {data && data.items.length > 0 ? (
          <TokenTable items={data.items} onRevoke={setRevoking} />
        ) : null}
        <nav className={styles.pager} aria-label="Token list pages">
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

      {revoking ? (
        <ConfirmDialog
          title="Revoke this token?"
          confirmLabel="Revoke token"
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            await client.request(revokeTokenContract, {
              params: { id: revoking.id },
            });
            setRevoking(null);
            await mutate();
          }}
        >
          <p>
            The token {revoking.label ? `"${revoking.label}" ` : ''}stops
            working at once. An agent that has not enrolled with it yet will be
            refused.
          </p>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

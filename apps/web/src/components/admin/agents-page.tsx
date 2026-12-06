'use client';

// Agents (E8-17, M4 to M7): who reports, from which address, and the lifecycle actions. Every action asks first.
// Revoking stops the agent at once and frees its address; rotating now replaces its credential at once, so the new
// credential must be installed on the host; asking for a rotation lets the agent do it itself on its next heartbeat.
// A new credential is shown once, like a token, and is never kept.
import {
  listAgentsContract,
  requestRotationContract,
  revokeAgentContract,
  rotateCredentialContract,
} from '@smd/api-contracts';
import type { AgentItem } from '@smd/api-contracts';
import { encodeIpForPath } from '@smd/validation';
import Link from 'next/link';
import { useState } from 'react';
import { useApi, useApiClient } from '../../lib/api';
import { formatAgo } from '../app-shell';
import styles from './admin.module.css';
import { ConfirmDialog } from './confirm-dialog';
import { failureText } from './failure';
import { SecretOnce } from './secret-once';
import { useCursorPaging } from './use-cursor-paging';

const PAGE_SIZE = 25;
type Action = 'revoke' | 'rotate' | 'request';

const ROTATION_TEXT = {
  none: 'none',
  requested: 'requested, waiting for the agent',
  pending: 'the agent registered a new credential',
} as const;

export function AgentsPage() {
  const client = useApiClient();
  const paging = useCursorPaging('agents');
  const { data, error, isLoading, mutate } = useApi(listAgentsContract, {
    query: { limit: PAGE_SIZE, cursor: paging.cursor },
  });
  const [pending, setPending] = useState<{
    agent: AgentItem;
    action: Action;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [credential, setCredential] = useState<{
    ip: string;
    value: string;
  } | null>(null);

  const run = async () => {
    if (!pending || !pending.agent.machine_ip) return;
    const ip = pending.agent.machine_ip;
    const params = { ip };
    if (pending.action === 'revoke') {
      await client.request(revokeAgentContract, { params });
      setNotice(`The agent on ${ip} was revoked and the address is free.`);
    } else if (pending.action === 'rotate') {
      const result = await client.request(rotateCredentialContract, { params });
      setCredential({ ip, value: result.credential });
      setNotice(
        `The credential of the agent on ${ip} was replaced. The old one no longer works.`,
      );
    } else {
      await client.request(requestRotationContract, { params });
      setNotice(
        `The agent on ${ip} was asked to rotate its credential on its next heartbeat.`,
      );
    }
    setPending(null);
    await mutate();
  };

  return (
    <section aria-labelledby="agents-heading">
      <h1 id="agents-heading">Agents</h1>

      {notice ? <p role="status">{notice}</p> : null}
      {credential ? (
        <SecretOnce
          label={`New credential for ${credential.ip}`}
          secret={credential.value}
          note="Install it on that host now: the agent stops authenticating until it has it. It cannot be shown again."
          onDismiss={() => setCredential(null)}
        />
      ) : null}

      {error ? (
        <div role="alert" className={styles.problem}>
          <p>{failureText('Could not load the agents', error)}</p>
          <button type="button" onClick={() => void mutate()}>
            Try again
          </button>
        </div>
      ) : null}
      {isLoading && !data ? <p role="status">Loading the agents…</p> : null}
      {data && data.items.length === 0 ? (
        <p role="status">No agents have enrolled yet.</p>
      ) : null}

      {data && data.items.length > 0 ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className={styles.hidden}>Agents</caption>
            <thead>
              <tr>
                <th scope="col">Address</th>
                <th scope="col">State</th>
                <th scope="col">Version</th>
                <th scope="col">Last seen</th>
                <th scope="col">Network</th>
                <th scope="col">Rotation</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((agent) => (
                <tr key={agent.agent_id}>
                  <th scope="row">
                    {agent.machine_ip ? (
                      <Link
                        href={`/machines/${encodeIpForPath(agent.machine_ip)}`}
                      >
                        {agent.machine_ip}
                      </Link>
                    ) : (
                      'none (revoked)'
                    )}
                  </th>
                  <td>{agent.status}</td>
                  <td>{agent.agent_version ?? 'n/a'}</td>
                  <td>
                    {agent.last_seen_at
                      ? formatAgo(Date.now(), Date.parse(agent.last_seen_at))
                      : 'never'}
                  </td>
                  <td>{agent.bound_cidr ?? 'n/a'}</td>
                  <td>{ROTATION_TEXT[agent.rotation]}</td>
                  <td>
                    {agent.status === 'active' && agent.machine_ip ? (
                      <div className={styles.actions}>
                        <button
                          type="button"
                          onClick={() =>
                            setPending({ agent, action: 'request' })
                          }
                        >
                          Ask to rotate
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setPending({ agent, action: 'rotate' })
                          }
                        >
                          Rotate now
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setPending({ agent, action: 'revoke' })
                          }
                        >
                          Revoke
                        </button>
                      </div>
                    ) : (
                      'none'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <nav className={styles.pager} aria-label="Agent list pages">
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

      {pending ? (
        <ConfirmDialog
          title={
            pending.action === 'revoke'
              ? `Revoke the agent on ${pending.agent.machine_ip}?`
              : pending.action === 'rotate'
                ? `Rotate the credential on ${pending.agent.machine_ip} now?`
                : `Ask the agent on ${pending.agent.machine_ip} to rotate?`
          }
          confirmLabel={
            pending.action === 'revoke'
              ? 'Revoke agent'
              : pending.action === 'rotate'
                ? 'Rotate now'
                : 'Ask to rotate'
          }
          onClose={() => setPending(null)}
          onConfirm={run}
        >
          {pending.action === 'revoke' ? (
            <p>
              The agent is rejected at once and its address is released. Its
              data stays. To monitor the machine again, create a new token and
              reinstall the agent.
            </p>
          ) : pending.action === 'rotate' ? (
            <p>
              The current credential stops working at once. You will see the new
              one once, and must install it on the host before the agent can
              report again.
            </p>
          ) : (
            <p>
              The agent creates a new credential itself on its next heartbeat
              and both work for 10 minutes. Nothing is shown here.
            </p>
          )}
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

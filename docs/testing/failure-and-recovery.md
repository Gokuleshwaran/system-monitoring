# Failure and recovery scenarios (E11-5, SMD-145)

Decision X: run on the local full stack (`test-environment.md`), never on production. Two kinds of scenario: **automated** ones with simulated agents that retry like the real agent (`failure-scenarios.mjs`), and **manual** ones that need a real agent on a real host because they test the agent's own queue and clock.

## 1. Automated scenarios

```sh
# after: supabase db reset, the stack up, the SIM_* settings exported (see load-and-soak.md)
node infrastructure/loadtest/failure-scenarios.mjs api-down       --outage-seconds 30 --agents 20
node infrastructure/loadtest/failure-scenarios.mjs proxy-restart  --outage-seconds 30
node infrastructure/loadtest/failure-scenarios.mjs worker-kill
node infrastructure/loadtest/failure-scenarios.mjs db-down        --db-container supabase_db_<project> --outage-seconds 30
```

While the simulated agents send, the script takes the component down (`docker compose stop <service>`, `kill` for the worker, `docker stop` for the database container) and brings it back after the outage (the worker is left to its restart policy). The simulated agents queue and retry in order (see `load-and-soak.md`). Then it judges the outcome:

| Check                             | Passes when                                                                                           |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- |
| No data lost                      | For fast, slow, device samples and top snapshots, **accepted equals generated** (the backlog drained) |
| No failure that was not transient | `unexpected_failures` is 0: only "no answer", 5xx and 429 are tolerated during the outage             |
| The stack recovered               | `/api/v1/ready` answers 200 within a minute after the scenario                                        |
| Nothing invented                  | Accepted never exceeds generated                                                                      |

Exit code 0 means recovered cleanly; 1 means a listed problem (the report file holds the details); 2 is a bad setting. After each scenario also read, by hand, what the script cannot see:

| Scenario        | Also check                                                                                                                                                                                                                       |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api-down`      | The simulated machines show **offline** in the dashboard only after the 45 s rule and clear after two healthy cycles; the audit log shows no gap in its own writes                                                               |
| `proxy-restart` | The dashboard recovers without a manual reload; the API logs show no restart of its own                                                                                                                                          |
| `worker-kill`   | `docker compose ps` shows the worker restarted; its log shows a new `Worker started` and `Evaluation cycle finished`; **no alert is opened twice** and none is lost (the lease and the compare-and-set make a second start safe) |
| `db-down`       | `/api/v1/ready` answers 503 while down and 200 after; the worker's `/healthz` is 503 then 200; the API returns problem+json errors (no stack traces, no connection strings in any response or log)                               |

## 2. Manual scenarios with a real agent

Run one real agent against the stack (an archive install on a real host) and a simulated fleet if you want load at the same time.

| Scenario               | How                                                                                         | Expected (from the approved design)                                                                                                                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network loss           | Block the host's outbound HTTPS to the stack (firewall rule) for 10 minutes, then remove it | The agent keeps collecting into its queue; retries with exponential backoff and jitter capped at 5 minutes; after the network returns it sends oldest first, one batch in flight; the server records **no gap** for the outage and the samples keep their original timestamps |
| Queue full             | Set a small queue limit (a few MB), block the network until it overflows, restore it        | The agent drops the **oldest raw samples** and records a **counted gap**; the heartbeat reports `dropped_samples_total`; recent data arrives; the agent does not crash or grow past the limit                                                                                 |
| Clock skew (ahead)     | Set the host clock 4 minutes ahead (with time sync off), then 6 minutes ahead               | The agent never rewrites `sample_time`; at 60 s it warns; at 270 s or more it reports "batches at risk"; at 6 minutes the API rejects samples as `sample_in_future` and the agent says so clearly                                                                             |
| Clock skew (behind)    | Set the host clock one day behind                                                           | Samples are accepted (the window behind is 30 days) with their own timestamps; no data is invented or reordered                                                                                                                                                               |
| Agent restart mid-send | Kill the agent process during a backlog drain (`kill -9`), start it again                   | The queue survives; unsent batches are sent again; the server's batch id makes the repeat a no-op (`already_accepted`), so no duplicate rows                                                                                                                                  |
| Credential revoked     | Revoke the agent in the dashboard while it runs                                             | The next call is refused immediately with `credential_revoked`; the agent stops sending and says why; nothing else breaks                                                                                                                                                     |
| Server certificate     | Replace the proxy certificate with one the agent does not trust                             | The agent refuses to send, logs the TLS failure, keeps its queue, and does not fall back to plain HTTP                                                                                                                                                                        |

Record for each: the commit, the host, the exact steps and times, what happened, and the verdict. Anything that differs from "expected" is a defect with the severity of the strategy page.

## 3. Gaps (stated)

- The automated scenarios have not run against the real stack on the dedicated machine; the judging logic is unit-tested.
- A database outage longer than the pooler's own limits, a disk-full on the database host and a partial network partition between services are not scripted.
- The manual scenarios need a real host and a person; they are executed in the consolidated phase.

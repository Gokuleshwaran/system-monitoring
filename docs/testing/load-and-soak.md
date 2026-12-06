# Load, soak and the agent simulator (E11-3, E11-7, E11-8)

Decision X: load and soak run on the local full stack (`test-environment.md`) on the dedicated machine, never on production, with a purpose-built Node simulator (no k6) plus three to five real agents running at the same time.

## 1. The simulator

`infrastructure/loadtest/simulate.mjs` runs N simulated agents through the real wire format. Every body comes from `@smd/test-data` and is **validated against the real contract schema before it is sent**, so the simulator cannot drift from the contracts.

```sh
pnpm install && pnpm build                       # the simulator imports the built packages
export SIM_BASE_URL=https://<test-host>          # the test stack, never production (a URL that looks like production is refused)
export SIM_CA_FILE=<root.crt>                    # when the stack uses a private authority
export SIM_JWT_SECRET=...  SIM_SUPABASE_URL=...  SIM_ADMIN_USER_ID=...   # as for the smoke test: a signed admin token is minted
node infrastructure/loadtest/simulate.mjs --agents 100 --seconds 600 --seed 1 --report load-100.json
```

| What it does      | Detail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Enrollment        | One admin-issued token per agent (bound to the agent's `/24` in the documentation ranges), then the real enroll call. **The API throttles enrollment per source at 10 a minute and 100 an hour** (decision R, never weakened for a test), so the default pace is `--enroll-per-second 0.15` (about 9 a minute: 100 agents take about 11 minutes) and a 429 is waited out for a minute. More than 100 agents cannot enroll from one source within an hour: use `--state-file <file>` (private, mode 0600), which saves the enrolled agents so later runs on the same database reuse them; delete the file after a `supabase db reset` |
| Traffic per agent | Metric batch and top processes every 5 s; heartbeat every 15 s; process inventory every 30 s; samples at 2 s, 5 s and 30 s cadences; start jittered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Failure injection | `--duplicate-rate` (resend a batch), `--reorder-rate` (send a window after the next one), `--bad-batch-rate` (an invalid batch on purpose), `--outage-agent-share` with `--outage-start-seconds` and `--outage-seconds` (silence, then the backlog with its **original timestamps**)                                                                                                                                                                                                                                                                                                                                                 |
| Counting          | Per endpoint: sent, ok, already accepted, **expected rejections (caused on purpose, counted apart)**, unexpected rejections by status, errors, p50, p95, p99 and max latency; samples sent and accepted                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Exit code         | `0` when there is no unexpected rejection or error; `1` otherwise; `2` for a bad setting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Clean-up          | `--revoke-at-end` revokes the simulated agents. The machine rows stay: **reset the database between runs** (`supabase db reset`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

**Retry, like the real agent.** Metric batches and top-process snapshots go out in order from a queue: an item that meets a transient failure (no answer, a 5xx, or a 429) stays queued and is retried on the next tick, and nothing behind it is sent first; at the end of the run the simulator makes a few more attempts to drain the queue. `samples.sent` counts samples **generated**; `samples.accepted` counts samples the server acknowledged, so a gap between them is data that was never delivered. For fault scenarios use `--tolerate-transient`: transient failures are then counted apart (`transient`) and do not make the verdict unclean, while a 4xx that was not caused on purpose still does.

Outages longer than the server's accepted sample age (30 days) are not a concern here; keep outages short (seconds to minutes) as the queue of a real agent would.

## 2. Comparing the report with the server (E11-6 integrity)

After a run, count what the database holds for the simulated machines and compare with `samples.accepted` in the report. The simulated machines are `192.0.2.0/24`, `198.51.100.0/24` and `203.0.113.0/24`.

```sql
select count(*) as fast_rows   from app.metric_samples_fast   where machine_ip <<= any (array['192.0.2.0/24','198.51.100.0/24','203.0.113.0/24']::cidr[]);
select count(*) as slow_rows   from app.metric_samples_slow   where machine_ip <<= any (array['192.0.2.0/24','198.51.100.0/24','203.0.113.0/24']::cidr[]);
select count(*) as device_rows from app.metric_device_samples where machine_ip <<= any (array['192.0.2.0/24','198.51.100.0/24','203.0.113.0/24']::cidr[]);
```

Expected: each count equals the accepted total of the report (duplicates and replays add nothing: the key is machine and sample time). A difference is a defect (S1 if data is lost or invented), recorded with the report file and the commit.

## 3. Performance run (E11-7): what to run and what to record

| Run            | Command (after a reset)                                                                                               | Compare with                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Baseline       | `--agents 10 --seconds 300`                                                                                           | The report must be clean                                 |
| Target load    | `--agents 100 --seconds 600`                                                                                          | About 50 requests per second; ingestion p95 under 200 ms |
| Headroom       | `--agents 200 --seconds 600`                                                                                          | Where latency or errors start                            |
| Faults at load | `--agents 100 --seconds 600 --duplicate-rate 0.05 --reorder-rate 0.05 --bad-batch-rate 0.02 --outage-agent-share 0.1` | No unexpected failure; duplicates absorbed               |

Read the other targets while the load runs: latest metrics p95 under 300 ms and 30-day history p95 under 500 ms (the history needs seeded data, see the gap below), the worker's evaluation cycle (its log, `Evaluation cycle finished`) under 5 s, and the agent overhead of the real agents under 2% of one core and 100 MB.

Every report states the commit, the host (CPU, memory, OS), the stack versions, the exact counts and percentiles. A target not measured is written "not measured".

## 4. Soak (E11-8)

Run `--agents 100 --seconds <days in seconds> --report soak.json` (the simulator accepts up to 7 days) with three to five real agents beside it. While it runs, record at least every hour: container memory and CPU of the API, worker and web (`docker stats`), the database size, the worker's `/healthz`, the open file count, and the queue depth of the real agents. At the end: no unexpected failure, memory flat (no steady growth over the last day), no worker restart, retention jobs ran, and the clean report. Any restart or growth is a defect with the log excerpt.

## 5. Gaps (stated)

- **History seeding** for the 30-day read target is not built; it is written when E11-7 is executed, from the same generators, into the partitioned metric tables.
- The simulator sends from one source address: the API's rate limits (E6-10) may answer `429` at load. That is a finding to record, not to hide: decide whether the limit or the test must change.
- It simulates agents, not hosts: CPU and memory cost of the real agent comes only from the real agents (E11-4, E11-10).
- The simulator was exercised by its unit tests and an in-process fake API in CI; it has not yet run against the real stack on the dedicated machine.

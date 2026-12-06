# Architecture (E12-13)

This is the overview. The rules that cannot be broken are in `CLAUDE.md`; every decision and its date is in [decisions.md](decisions.md).

## 1. Components

| Component           | Technology                                                 | Responsibility                                                                                                                                  |
| ------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Agent**           | TypeScript on a pinned Node.js 22                          | Runs on each authorized Windows or Linux machine or VM. Collects metrics, keeps a bounded local queue, sends them over HTTPS                    |
| **API**             | Express (`apps/api`)                                       | Authenticates agents and dashboard users, validates every payload against the shared contracts, writes through database functions, serves reads |
| **Worker**          | Same code base, separate process                           | Evaluates alert rules every 15 s under a database lease, opens, escalates and clears alerts, writes recommendations                             |
| **Dashboard**       | Next.js (`apps/web`)                                       | The only user interface: inventory, machine detail, history, processes, alerts, recommendations, settings, enrollment                           |
| **Database**        | Supabase PostgreSQL                                        | Machines, agents, metrics (partitioned), processes, alerts, audit; retention by `pg_cron`; access only through least-privilege roles            |
| **Proxy**           | Caddy                                                      | TLS, one host name: `/api/*` to the API, everything else to the web app                                                                         |
| **Shared packages** | `shared-types`, `validation`, `api-contracts`, `test-data` | One definition of every field, limit and endpoint used by the agent, API and dashboard                                                          |

## 2. Data flow

```text
 monitored machine                                   server host (one Docker host)               hosted Supabase
+----------------+   HTTPS (agent credential)   +-------------------------------------+     +------------------+
|     agent      | ---------------------------> | proxy -> api  --(smd_api role)-----+-+---> |   PostgreSQL     |
| collect, queue |      outbound only           |        |                           | |     |  app.* tables    |
+----------------+                              |        +-> worker (smd_worker role)+-+---> |  pg_cron jobs    |
                                                |   web (Next.js)                     |     +------------------+
 browser  --HTTPS (Supabase token)--> proxy ----+-> web, then /api/* calls with the user's Bearer token
```

1. The agent samples (CPU and memory every 2 s, slower metrics every 5 s, devices every 30 s, top processes every 5 s, the full process list every 30 s), validates and normalizes, and writes to its SQLite queue in the same step.
2. Every 5 s it sends a batch with a stable batch id. The API authenticates the agent, validates the batch, applies identity and IP rules, and writes it through a database function in one transaction; only then does it acknowledge. A repeated batch id is a no-op.
3. The worker reads recent data, applies the rules, and applies alert actions through compare-and-set functions.
4. The dashboard polls the API about every 5 s (paused when the tab is hidden) and reads latest values, history with server-side downsampling, processes, alerts and recommendations.

## 3. Trust boundaries

| Boundary                            | Rule                                                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Agent to API                        | HTTPS only; an agent credential (`smdc_`, shown once, stored as SHA-256 only); one active agent per IP; the IP an agent reports is a claim the server checks |
| Browser to API                      | A Supabase access token; the API verifies it and loads the user's role on **every** request; deny by default                                                 |
| API and worker to database          | Direct pooler connection with roles `smd_api` and `smd_worker`; writes only through named `security definer` functions; **no service-role key anywhere**     |
| Agent to database, browser to agent | **Never.** The agent cannot reach Supabase; the browser cannot reach an agent; no agent listens on a port                                                    |
| Server to monitored host            | None. The product is **read-only**: no remote command, no process control, no remediation                                                                    |
| Container to host                   | The Docker agent gets a reviewed minimal set (host network, read-only `/proc`); never privileged                                                             |

## 4. Identity rules

- **The machine's IP address is its identity and primary key** (`machines.ip_address`, PostgreSQL `inet`). There is no `machine_id`. A host that changes IP becomes a new machine record; the old one is kept and marked stale; nothing is merged.
- **`agent_id` is an authentication and audit identifier**, never a machine key.
- Release 1 is **one organization** with a global IP key; overlapping private ranges across networks are unsupported.
- Enrollment tokens (`smdt_`) are admin-issued, one-time, expiring and bound to a network (`bound_cidr`); an IP outside it is refused and audited. Credentials are rotated by the agent (two phase) or by admin request; revocation is immediate.

## 5. Data correctness

Samples carry UTC sample times that replays keep. Unavailable is distinct from zero everywhere (`null`, never `0`). Batches are idempotent; the queue is bounded with a counted gap on overflow; the API accepts a limited clock skew window. Retention: detailed metrics 30 days; top processes at 5 s for 24 h then one per minute to 30 days.

## 6. Known limitations (release 1)

IP-only identity (DHCP, VPN, reused addresses); IPv6 deferred; NVIDIA GPUs only; alerts are in-app and acknowledge-only; no multi-tenancy; no self-update of agents; no Authenticode signature; the Windows service account's DPAPI use, GPU in Docker and real-host results are verified only in the consolidated test phase (`testing/acceptance.md`). The full list of deferred items is at the end of `.claude/OPEN_DECISIONS.md`.

## 7. Where to look in the code

`apps/agent/src` (collectors, queue, transport, lifecycle), `apps/api/src` (routes, auth, repositories, worker), `apps/web/src`, `packages/*`, `supabase/migrations` and `supabase/tests`, `infrastructure/` (Docker, Compose, packaging, scripts, release, load test tools).
